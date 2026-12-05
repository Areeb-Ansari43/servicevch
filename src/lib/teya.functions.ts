import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { resolveStaffEmail } from "@/lib/email-admin.functions";

/**
 * Staff-only actions for the Teya card machine. Everything that touches Teya or the stored
 * credentials runs on the server; the browser only ever sees statuses and card last-4 digits.
 */

type Db = any;
const EPOS_INSTANCE = "vch-fleet-crm";

async function staff(context: unknown) {
  const email = await resolveStaffEmail(context as any);
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  const teya = await import("@/lib/teya.server");
  return { email, db: supabaseAdmin as Db, teya };
}

const tablesMissing = (msg?: string) => /teya_(connections|payments)|does not exist|schema cache/i.test(msg ?? "");
const SETUP_SQL = "supabase/manual/2026-12-05-teya-card-machine.sql";

async function activeConnection(db: Db, teya: typeof import("@/lib/teya.server")) {
  const { data, error } = await db
    .from("teya_connections")
    .select("*")
    .eq("active", true)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) {
    if (tablesMissing(error.message)) throw new Error(`Card machine tables aren't set up yet. Run ${SETUP_SQL} in Supabase.`);
    throw new Error(error.message);
  }
  if (!data) throw new Error("No card machine is paired yet. Pair one on the Card Payments page.");
  const clientSecret = await teya.decryptSecret(data.client_secret_enc);
  return {
    row: data,
    conn: {
      storeId: data.store_id,
      terminalId: data.terminal_id,
      credentials: { clientId: data.client_id, clientSecret, scopes: data.scopes ?? [] },
    },
  };
}

/** Snapshot -> the fields we keep and show. */
function fromSnapshot(s: import("@/lib/teya.server").PaymentSnapshot) {
  const card = s.metadata?.payment_method_details?.card;
  return {
    status: s.status,
    progress_status: s.progress_status ?? null,
    status_reason: s.status_reason ?? null,
    card_brand: card?.brand ?? null,
    card_last4: card?.last4 ?? null,
    auth_code: s.metadata?.payment_method_details?.authorisation_code ?? null,
    gateway_payment_id: s.gateway_payment_id ?? null,
  };
}

export const teyaStatusFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { db, teya } = await staff(context);
    const cfg = teya.teyaConfig();
    const { data, error } = await db
      .from("teya_connections")
      .select("id,label,store_id,terminal_id,environment,created_at,paired_by")
      .eq("active", true)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    return {
      configured: cfg.configured,
      environment: cfg.env,
      tablesReady: !(error && tablesMissing(error.message)),
      connection: data
        ? {
            label: data.label as string | null,
            terminalId: data.terminal_id as string,
            environment: data.environment as string,
            pairedAt: data.created_at as string,
            pairedBy: data.paired_by as string | null,
            // A machine paired in Teya's test environment won't work once TEYA_ENV is production.
            envMismatch: data.environment !== cfg.env,
          }
        : null,
    };
  });

export const teyaStartPairingFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d) => z.object({ label: z.string().trim().max(60).optional() }).parse(d))
  .handler(async ({ data, context }) => {
    const { teya } = await staff(context);
    try {
      return { ok: true as const, ...(await teya.startPairing(data.label || "VCH office", crypto.randomUUID())) };
    } catch (err) {
      return { ok: false as const, error: err instanceof Error ? err.message : "Couldn't start pairing" };
    }
  });

/** Call repeatedly while the code is on screen; each call waits up to ~25s. */
export const teyaWaitPairingFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d) => z.object({ pairingId: z.string().min(1).max(100), label: z.string().max(60).optional() }).parse(d))
  .handler(async ({ data, context }) => {
    const { db, teya, email } = await staff(context);
    try {
      const out = await teya.waitForPairing(data.pairingId, 25000);
      if (out.status !== "PAIRED") return { ok: true as const, status: out.status };
      if (!out.credentials) {
        return {
          ok: false as const,
          error: "The card machine paired, but Teya only sends the keys once and they were missed. Please pair again.",
        };
      }
      const enc = await teya.encryptSecret(out.credentials.clientSecret);
      // One active card machine at a time: the newest pairing replaces the previous one.
      const { error: offErr } = await db.from("teya_connections").update({ active: false }).eq("active", true);
      if (offErr && tablesMissing(offErr.message))
        return { ok: false as const, error: `Card machine tables aren't set up yet. Run ${SETUP_SQL} in Supabase, then pair again.` };
      const { error } = await db.from("teya_connections").insert({
        label: data.label || "VCH office",
        store_id: out.storeId,
        terminal_id: out.terminalId,
        client_id: out.credentials.clientId,
        client_secret_enc: enc,
        scopes: out.credentials.scopes,
        environment: teya.teyaConfig().env,
        paired_by: email,
        active: true,
      });
      if (error) return { ok: false as const, error: `Paired, but saving failed: ${error.message}` };
      return { ok: true as const, status: "PAIRED" as const, terminalId: out.terminalId };
    } catch (err) {
      return { ok: false as const, error: err instanceof Error ? err.message : "Pairing failed" };
    }
  });

export const teyaUnpairFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { db, teya } = await staff(context);
    const { error } = await db.from("teya_connections").update({ active: false }).eq("active", true);
    teya.forgetTokens();
    return error ? { ok: false as const, error: error.message } : { ok: true as const };
  });

/** Sends an amount to the card machine. Amount in pounds (e.g. 230.5). */
export const teyaChargeFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d) =>
    z
      .object({
        amount: z.number().positive().max(20000),
        description: z.string().trim().min(1).max(200),
        driverId: z.string().uuid().nullable().optional(),
        driverName: z.string().max(200).nullable().optional(),
      })
      .parse(d),
  )
  .handler(async ({ data, context }) => {
    const { db, teya, email } = await staff(context);
    try {
      const { row: connRow, conn } = await activeConnection(db, teya);
      const amountPence = Math.round(data.amount * 100);
      const id = crypto.randomUUID();
      const reference = `VCH-${id.slice(0, 8).toUpperCase()}`;
      const { error: insErr } = await db.from("teya_payments").insert({
        id,
        connection_id: connRow.id,
        merchant_reference: reference,
        driver_id: data.driverId ?? null,
        driver_name: data.driverName ?? null,
        description: data.description,
        amount_pence: amountPence,
        status: "NEW",
        created_by: email,
      });
      if (insErr) throw new Error(insErr.message);
      const idempotencyKey = crypto.randomUUID();
      let snap;
      try {
        snap = await teya.createPaymentRequest(conn, { amountPence, reference, idempotencyKey, eposInstanceId: EPOS_INSTANCE });
      } catch (err) {
        // A dropped connection may still have created it: retry once with the same key (Teya returns the same payment).
        if (err instanceof teya.TeyaError && err.code === "unreachable") {
          snap = await teya.createPaymentRequest(conn, { amountPence, reference, idempotencyKey, eposInstanceId: EPOS_INSTANCE });
        } else {
          await db.from("teya_payments").update({ status: "FAILED", status_reason: (err as Error).message, updated_at: new Date().toISOString() }).eq("id", id);
          throw err;
        }
      }
      await db
        .from("teya_payments")
        .update({ payment_request_id: snap.payment_request_id, ...fromSnapshot(snap), updated_at: new Date().toISOString() })
        .eq("id", id);
      return { ok: true as const, id, reference, status: snap.status, amountPence };
    } catch (err) {
      return { ok: false as const, error: err instanceof Error ? err.message : "Couldn't send to the card machine" };
    }
  });

/** Follows a payment for up to ~20s and returns where it is. Call again until it's final. */
export const teyaFollowFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d) => z.object({ id: z.string().uuid() }).parse(d))
  .handler(async ({ data, context }) => {
    const { db, teya } = await staff(context);
    const { data: p, error } = await db.from("teya_payments").select("*").eq("id", data.id).maybeSingle();
    if (error || !p) return { ok: false as const, error: error?.message || "Payment not found" };
    const done = (teya.FINAL as readonly string[]).includes(p.status);
    if (done || !p.payment_request_id) return { ok: true as const, payment: p, progressText: null };
    try {
      const { conn } = await activeConnection(db, teya);
      const snap = await teya.followPayment(conn, p.payment_request_id, 20000);
      const patch = { ...fromSnapshot(snap), updated_at: new Date().toISOString() };
      const { data: updated } = await db.from("teya_payments").update(patch).eq("id", data.id).select("*").maybeSingle();
      return {
        ok: true as const,
        payment: updated ?? { ...p, ...patch },
        progressText: snap.progress_status ? (teya.PROGRESS_TEXT[snap.progress_status] ?? "Card machine is working…") : null,
      };
    } catch (err) {
      return { ok: false as const, error: err instanceof Error ? err.message : "Couldn't check the payment" };
    }
  });

export const teyaCancelFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d) => z.object({ id: z.string().uuid() }).parse(d))
  .handler(async ({ data, context }) => {
    const { db, teya } = await staff(context);
    const { data: p } = await db.from("teya_payments").select("payment_request_id,status").eq("id", data.id).maybeSingle();
    if (!p?.payment_request_id) return { ok: false as const, error: "Payment not found" };
    try {
      const { conn } = await activeConnection(db, teya);
      await teya.cancelPaymentRequest(conn, p.payment_request_id);
      await db.from("teya_payments").update({ status: "CANCELLING", updated_at: new Date().toISOString() }).eq("id", data.id);
      return { ok: true as const };
    } catch (err) {
      return { ok: false as const, error: err instanceof Error ? err.message : "Couldn't cancel" };
    }
  });

/** Marks a successful card payment as recorded in the CRM (rent settled, charge added...). */
export const teyaMarkAppliedFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d) => z.object({ id: z.string().uuid() }).parse(d))
  .handler(async ({ data, context }) => {
    const { db } = await staff(context);
    const { error } = await db
      .from("teya_payments")
      .update({ applied_at: new Date().toISOString() })
      .eq("id", data.id)
      .eq("status", "SUCCESSFUL")
      .is("applied_at", null);
    return error ? { ok: false as const, error: error.message } : { ok: true as const };
  });

export const teyaListPaymentsFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d) => z.object({ limit: z.number().int().min(1).max(200).optional() }).parse(d ?? {}))
  .handler(async ({ data, context }) => {
    const { db } = await staff(context);
    const { data: rows, error } = await db
      .from("teya_payments")
      .select("id,merchant_reference,driver_id,driver_name,description,amount_pence,status,status_reason,card_brand,card_last4,auth_code,applied_at,created_by,created_at")
      .order("created_at", { ascending: false })
      .limit(data.limit ?? 50);
    if (error) return { ok: false as const, error: tablesMissing(error.message) ? `Run ${SETUP_SQL} in Supabase first.` : error.message, rows: [] };
    return { ok: true as const, rows: rows ?? [] };
  });
