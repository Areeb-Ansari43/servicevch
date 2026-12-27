import { getRuntimeEnv } from "@/integrations/supabase/config";

/**
 * Teya card machine link (POSLink cloud API, direct integration).
 *
 * Flow: the CRM pairs with a card machine by showing a six-digit code that staff enter on the
 * machine (Menu → POS integrations → Integrated mode → Enter pairing code). Teya then gives the
 * CRM store-bound credentials and the machine's terminal ID. To take a payment the CRM creates
 * a payment request; the machine picks it up, the customer taps or inserts their card, and the
 * CRM follows the request's status (Server-Sent Events) until it is SUCCESSFUL, FAILED or
 * CANCELLED.
 *
 * Settings (environment variables, never in code):
 *   TEYA_ENV                     "staging" (default, Teya's test environment) or "production"
 *   TEYA_PARTNER_CLIENT_ID       Client ID of the pairing application made on partner.teya.xyz
 *   TEYA_PARTNER_CLIENT_SECRET   its Client Secret
 *   TEYA_API_BASE / TEYA_TOKEN_URL   optional overrides if Teya gives different addresses
 *   TEYA_ENCRYPTION_KEY          optional; key used to encrypt the store secret in the database
 *                                (falls back to the Supabase service role key)
 * Card numbers never pass through the CRM: only the amount goes out, and the result (status,
 * card brand, last 4 digits, auth code) comes back.
 */

export type TeyaEnv = "staging" | "production";
export const FINAL = ["SUCCESSFUL", "FAILED", "CANCELLED"] as const;
export type PaymentStatus = "NEW" | "IN_PROGRESS" | "SUCCESSFUL" | "CANCELLING" | "CANCELLED" | "FAILED";

export type PaymentSnapshot = {
  payment_request_id: string;
  status: PaymentStatus;
  progress_status?: string;
  status_reason?: string;
  updated_at?: string;
  requested_amount?: { amount: number; currency: string; tip?: number };
  merchant_reference?: string;
  gateway_payment_id?: string;
  metadata?: {
    payment_method_details?: {
      card?: { last4?: string; brand?: string; type?: string };
      authorisation_code?: string;
      response_code?: string;
    };
  };
};

export type StoreCredentials = { clientId: string; clientSecret: string; scopes: string[] };

export function teyaConfig() {
  const env: TeyaEnv = (getRuntimeEnv("TEYA_ENV") ?? "").trim().toLowerCase() === "production" ? "production" : "staging";
  const tld = env === "production" ? "com" : "xyz";
  const apiBase = (getRuntimeEnv("TEYA_API_BASE") ?? `https://api.teya.${tld}`).trim().replace(/\/+$/, "");
  const tokenUrl = (getRuntimeEnv("TEYA_TOKEN_URL") ?? `https://id.teya.${tld}/oauth/v2/oauth-token`).trim();
  const partnerId = (getRuntimeEnv("TEYA_PARTNER_CLIENT_ID") ?? "").trim();
  const partnerSecret = (getRuntimeEnv("TEYA_PARTNER_CLIENT_SECRET") ?? "").trim();
  return { env, apiBase, tokenUrl, partnerId, partnerSecret, configured: Boolean(partnerId && partnerSecret) };
}

/** Teya asks every integration to identify itself. */
const USER_AGENT = "VCH-Fleet-CRM/1.0 (POSLink direct)";

export class TeyaError extends Error {
  constructor(
    message: string,
    public code: string,
    public status?: number,
  ) {
    super(message);
  }
}

async function failFrom(res: Response, what: string): Promise<never> {
  const text = (await res.text().catch(() => "")).slice(0, 300).replace(/\s+/g, " ");
  let code = `http_${res.status}`;
  try {
    const j = JSON.parse(text);
    if (j?.code) code = String(j.code);
  } catch {
    /* not JSON */
  }
  // Never log tokens or secrets: only the status and Teya's error code/description.
  console.warn(`[teya] ${what} -> ${res.status} ${code}`);
  const friendly =
    res.status === 401 || res.status === 403
      ? "Teya refused the CRM's credentials"
      : res.status === 404
        ? "Teya couldn't find that card machine or payment"
        : res.status === 409
          ? "Teya saw this request twice with different details"
          : res.status >= 500
            ? "Teya is having problems right now"
            : `Teya error ${code}`;
  throw new TeyaError(`${friendly} (${what}).`, code, res.status);
}

/* ---------------- Access tokens (client credentials), cached until shortly before expiry ---------------- */

const tokenCache = new Map<string, { token: string; until: number }>();

export async function getAccessToken(clientId: string, clientSecret: string, scope?: string): Promise<string> {
  const key = `${clientId}|${scope ?? ""}`;
  const hit = tokenCache.get(key);
  if (hit && hit.until > Date.now()) return hit.token;
  const { tokenUrl } = teyaConfig();
  const body = new URLSearchParams({ grant_type: "client_credentials" });
  if (scope) body.set("scope", scope);
  const res = await fetch(tokenUrl, {
    method: "POST",
    headers: {
      Authorization: `Basic ${btoa(`${clientId}:${clientSecret}`)}`,
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": USER_AGENT,
    },
    body,
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) await failFrom(res, "sign-in");
  const j = (await res.json()) as { access_token?: string; expires_in?: number };
  if (!j.access_token) throw new TeyaError("Teya didn't return an access token.", "no_token");
  // Refresh at 80% of the token's life so a payment is never interrupted.
  tokenCache.set(key, { token: j.access_token, until: Date.now() + (j.expires_in ?? 900) * 800 });
  return j.access_token;
}

export function forgetTokens() {
  tokenCache.clear();
}

/* ---------------- Server-Sent Events reader ---------------- */

export type SseEvent = { event: string; data: string };

/** Parses an SSE text stream into events (exported for tests). Comments (":keepalive") are skipped. */
export function parseSse(chunk: string): { events: SseEvent[]; rest: string } {
  const events: SseEvent[] = [];
  const blocks = chunk.replace(/\r\n/g, "\n").split("\n\n");
  const rest = blocks.pop() ?? "";
  for (const block of blocks) {
    let event = "message";
    const data: string[] = [];
    for (const line of block.split("\n")) {
      if (!line || line.startsWith(":")) continue;
      const i = line.indexOf(":");
      const field = i === -1 ? line : line.slice(0, i);
      const value = i === -1 ? "" : line.slice(i + 1).replace(/^ /, "");
      if (field === "event") event = value;
      else if (field === "data") data.push(value);
    }
    if (data.length || event !== "message") events.push({ event, data: data.join("\n") });
  }
  return { events, rest };
}

/**
 * Opens an SSE stream and hands each event to `onEvent` until it returns true (done), the stream
 * closes, or `maxMs` passes. Returns whether it finished because onEvent said done.
 */
export async function readSse(
  url: string,
  token: string,
  onEvent: (e: SseEvent) => boolean,
  maxMs: number,
): Promise<boolean> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), maxMs);
  try {
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${token}`, Accept: "text/event-stream", "User-Agent": USER_AGENT },
      signal: ctl.signal,
    });
    if (!res.ok) await failFrom(res, "status stream");
    const ct = res.headers.get("content-type") ?? "";
    if (!res.body || !/event-stream/.test(ct)) {
      // A plain JSON answer (e.g. already final): treat it as one full event.
      const text = await res.text();
      return onEvent({ event: "full", data: text });
    }
    const reader = res.body.getReader();
    // Our time limit must also stop a read that is waiting for the next event.
    ctl.signal.addEventListener("abort", () => void reader.cancel().catch(() => {}), { once: true });
    const dec = new TextDecoder();
    let buf = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      const { events, rest } = parseSse(buf);
      buf = rest;
      for (const e of events) {
        if (onEvent(e)) {
          ctl.abort();
          return true;
        }
      }
    }
    return false;
  } catch (err) {
    if (err instanceof TeyaError) throw err;
    if (ctl.signal.aborted) return false; // our own time limit
    throw new TeyaError("Couldn't reach Teya.", "unreachable");
  } finally {
    clearTimeout(timer);
  }
}

/* ---------------- Pairing ---------------- */

export async function startPairing(name: string, idempotencyKey: string) {
  const cfg = teyaConfig();
  if (!cfg.configured) throw new TeyaError("Teya isn't set up yet (partner credentials missing).", "not_configured");
  const token = await getAccessToken(cfg.partnerId, cfg.partnerSecret, "epos_pairing");
  const res = await fetch(`${cfg.apiBase}/poslink/v1/epos/pairings`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Idempotency-Key": idempotencyKey,
      "Content-Type": "application/json",
      "User-Agent": USER_AGENT,
    },
    body: JSON.stringify({ name }),
    signal: AbortSignal.timeout(15000),
  });
  if (res.status !== 201 && !res.ok) await failFrom(res, "pairing");
  const j = (await res.json()) as { pairing_id: string; user_code: string; expires_at: string };
  return { pairingId: j.pairing_id, userCode: j.user_code, expiresAt: j.expires_at };
}

export type PairingOutcome =
  | { status: "PAIRED"; storeId: string; terminalId: string; credentials: StoreCredentials | null }
  | { status: "EXPIRED" | "CANCELLED" | "PENDING" };

/** Waits up to `maxMs` for the code to be entered on a card machine. */
export async function waitForPairing(pairingId: string, maxMs = 25000): Promise<PairingOutcome> {
  const cfg = teyaConfig();
  const token = await getAccessToken(cfg.partnerId, cfg.partnerSecret, "epos_pairing");
  let outcome: PairingOutcome = { status: "PENDING" };
  await readSse(
    `${cfg.apiBase}/poslink/v1/epos/pairings/${encodeURIComponent(pairingId)}/events`,
    token,
    (e) => {
      if (e.event === "paired") {
        const d = JSON.parse(e.data || "{}");
        outcome = {
          status: "PAIRED",
          storeId: String(d.store_id ?? ""),
          terminalId: String(d.terminal_id ?? ""),
          // Delivered only the first time: may be missing on a reconnect.
          credentials: d.client_id && d.client_secret ? { clientId: d.client_id, clientSecret: d.client_secret, scopes: d.scopes ?? [] } : null,
        };
        return true;
      }
      if (e.event === "expired") return (outcome = { status: "EXPIRED" }), true;
      if (e.event === "cancelled") return (outcome = { status: "CANCELLED" }), true;
      return false;
    },
    maxMs,
  );
  return outcome;
}

/* ---------------- Payments ---------------- */

export type Connection = { storeId: string; terminalId: string; credentials: StoreCredentials };

async function storeToken(c: Connection) {
  return getAccessToken(c.credentials.clientId, c.credentials.clientSecret, c.credentials.scopes.join(" ") || undefined);
}

export async function createPaymentRequest(
  c: Connection,
  p: { amountPence: number; reference: string; idempotencyKey: string; eposInstanceId: string },
): Promise<PaymentSnapshot> {
  if (!Number.isInteger(p.amountPence) || p.amountPence <= 0) throw new TeyaError("The amount must be more than £0.", "bad_amount");
  const { apiBase } = teyaConfig();
  const token = await storeToken(c);
  const res = await fetch(`${apiBase}/poslink/v3/payment-requests`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Idempotency-Key": p.idempotencyKey,
      "Content-Type": "application/json",
      Accept: "application/json",
      "User-Agent": USER_AGENT,
    },
    body: JSON.stringify({
      store_id: c.storeId,
      terminal_id: c.terminalId,
      requested_amount: { amount: p.amountPence, currency: "GBP" },
      transaction_type: "SALE",
      merchant_reference: p.reference,
      epos_instance_id: p.eposInstanceId,
    }),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) await failFrom(res, "sending the payment");
  return (await res.json()) as PaymentSnapshot;
}

/**
 * Follows a payment for up to `maxMs`. Returns the latest snapshot: final if the payment
 * finished in that time, otherwise the current in-progress state (call again to keep waiting).
 */
export async function followPayment(c: Connection, paymentRequestId: string, maxMs = 20000): Promise<PaymentSnapshot> {
  const { apiBase } = teyaConfig();
  const token = await storeToken(c);
  let snap: PaymentSnapshot = { payment_request_id: paymentRequestId, status: "NEW" };
  await readSse(
    `${apiBase}/poslink/v3/payment-requests/${encodeURIComponent(paymentRequestId)}`,
    token,
    (e) => {
      if (!e.data) return false;
      let d: Partial<PaymentSnapshot>;
      try {
        d = JSON.parse(e.data);
      } catch {
        return false;
      }
      // "diff" events only carry what changed; merge them into the snapshot.
      snap = e.event === "full" ? ({ ...d } as PaymentSnapshot) : { ...snap, ...d };
      if (snap.status !== "IN_PROGRESS") delete snap.progress_status;
      return (FINAL as readonly string[]).includes(snap.status);
    },
    maxMs,
  );
  return snap;
}

/** Asks the machine to cancel. Only works before a card is presented; the final status says. */
export async function cancelPaymentRequest(c: Connection, paymentRequestId: string) {
  const { apiBase } = teyaConfig();
  const token = await storeToken(c);
  const res = await fetch(`${apiBase}/poslink/v2/payment-requests/${encodeURIComponent(paymentRequestId)}`, {
    method: "PATCH",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "User-Agent": USER_AGENT },
    body: JSON.stringify({ status: "CANCELLING" }),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) await failFrom(res, "cancelling");
}

/* ---------------- Encrypting the store secret at rest (AES-GCM) ---------------- */

async function aesKey(): Promise<CryptoKey> {
  const material = (getRuntimeEnv("TEYA_ENCRYPTION_KEY") ?? getRuntimeEnv("SUPABASE_SERVICE_ROLE_KEY") ?? "").trim();
  if (!material) throw new TeyaError("No encryption key available on the server.", "no_key");
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`teya:${material}`));
  return crypto.subtle.importKey("raw", hash, "AES-GCM", false, ["encrypt", "decrypt"]);
}

const b64 = (u: Uint8Array) => btoa(String.fromCharCode(...u));
const unb64 = (s: string) => Uint8Array.from(atob(s), (ch) => ch.charCodeAt(0));

export async function encryptSecret(plain: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await aesKey(), new TextEncoder().encode(plain)));
  return `v1.${b64(iv)}.${b64(ct)}`;
}

export async function decryptSecret(enc: string): Promise<string> {
  const [v, iv, ct] = enc.split(".");
  if (v !== "v1" || !iv || !ct) throw new TeyaError("Stored card machine secret is unreadable. Pair again.", "bad_secret");
  try {
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(iv) }, await aesKey(), unb64(ct));
    return new TextDecoder().decode(plain);
  } catch {
    throw new TeyaError("Stored card machine secret can't be decrypted (the key changed). Pair again.", "bad_secret");
  }
}

/** Staff-facing words for each step the machine reports. */
export const PROGRESS_TEXT: Record<string, string> = {
  SENT_TO_PAYMENT_APP: "Sending to card machine…",
  RECEIVED: "Card machine received the payment",
  WAITING_FOR_CARD_ENTRY: "Waiting for card…",
  INSERT_CARD: "Insert card",
  CARD_PRESENTED: "Processing card…",
  PIN_ENTRY: "Enter PIN on card machine",
  TIP_SELECTION: "Choose tip on card machine",
  APP_SELECTION: "Select card application",
  DCC_SELECTION: "Choose currency on card machine",
  REMOVE_CARD: "Remove card",
};
