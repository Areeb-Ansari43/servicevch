import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useServerFn } from "@tanstack/react-start";
import { CheckCircle2, CreditCard, Link2, Loader2, RefreshCw, Unlink, X, XCircle } from "lucide-react";
import {
  teyaCancelFn,
  teyaChargeFn,
  teyaFollowFn,
  teyaListPaymentsFn,
  teyaMarkAppliedFn,
  teyaStartPairingFn,
  teyaStatusFn,
  teyaUnpairFn,
  teyaWaitPairingFn,
} from "@/lib/teya.functions";

export const gbp = (pence: number) =>
  `£${(pence / 100).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

type Status = Awaited<ReturnType<typeof teyaStatusFn>>;

/** Is a card machine paired? (null while loading) */
export function useTeyaStatus() {
  const statusFn = useServerFn(teyaStatusFn);
  const [status, setStatus] = useState<Status | null>(null);
  const refresh = useCallback(async () => {
    try {
      setStatus(await statusFn());
    } catch {
      setStatus(null);
    }
  }, [statusFn]);
  useEffect(() => {
    void refresh();
  }, [refresh]);
  return { status, refresh, ready: Boolean(status?.configured && status?.connection && !status.connection.envMismatch) };
}

type Phase = "sending" | "waiting" | "success" | "failed" | "cancelled" | "error";

/**
 * Sends an amount to the paired Teya card machine and shows what's happening on it until the
 * payment finishes. On success it runs `onSuccess` (e.g. marks the rent paid) and records that.
 */
export function TeyaChargeDialog({
  amount,
  description,
  driverId,
  driverName,
  onSuccess,
  onClose,
}: {
  amount: number;
  description: string;
  driverId?: string | null;
  driverName?: string | null;
  onSuccess?: (info: { reference: string; cardLast4: string | null; cardBrand: string | null }) => Promise<void> | void;
  onClose: (paid: boolean) => void;
}) {
  const charge = useServerFn(teyaChargeFn);
  const follow = useServerFn(teyaFollowFn);
  const cancel = useServerFn(teyaCancelFn);
  const markApplied = useServerFn(teyaMarkAppliedFn);
  const [phase, setPhase] = useState<Phase>("sending");
  const [message, setMessage] = useState("Sending to card machine…");
  const [error, setError] = useState<string | null>(null);
  const [card, setCard] = useState<{ brand: string | null; last4: string | null; auth: string | null }>({ brand: null, last4: null, auth: null });
  const [recordError, setRecordError] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const idRef = useRef<string | null>(null);
  const alive = useRef(true);
  const started = useRef(false);

  const run = useCallback(async () => {
    setPhase("sending");
    setError(null);
    setMessage("Sending to card machine…");
    const res = await charge({ data: { amount, description, driverId: driverId ?? null, driverName: driverName ?? null } });
    if (!res.ok) {
      setPhase("error");
      setError(res.error);
      return;
    }
    idRef.current = res.id;
    setPhase("waiting");
    setMessage("Waiting for card… ask the driver to tap, insert or swipe.");
    // Follow until final (each call waits up to ~20s on the server).
    for (let i = 0; i < 40 && alive.current; i++) {
      const f = await follow({ data: { id: res.id } });
      if (!f.ok) {
        setMessage("Checking the card machine again…");
        await new Promise((r) => setTimeout(r, 2000));
        continue;
      }
      const p = f.payment as any;
      if (f.progressText) setMessage(f.progressText);
      if (p.status === "SUCCESSFUL") {
        setCard({ brand: p.card_brand, last4: p.card_last4, auth: p.auth_code });
        setPhase("success");
        try {
          // Only marked "recorded" once the CRM side is done; otherwise it waits on the Card Payments page.
          if (onSuccess) {
            await onSuccess({ reference: res.reference, cardLast4: p.card_last4, cardBrand: p.card_brand });
            await markApplied({ data: { id: res.id } });
          }
        } catch (err) {
          setRecordError(
            `The card was charged, but updating the CRM failed: ${err instanceof Error ? err.message : String(err)}. It's listed on the Card Payments page to record.`,
          );
        }
        return;
      }
      if (p.status === "FAILED") {
        setPhase("failed");
        setError(p.status_reason ? `Declined or failed (${String(p.status_reason).toLowerCase().replace(/_/g, " ")}).` : "The payment failed or was declined.");
        return;
      }
      if (p.status === "CANCELLED") {
        setPhase("cancelled");
        return;
      }
    }
    if (alive.current) {
      setPhase("error");
      setError("No answer from the card machine. Check it's on, online and in Integrated mode. The payment is listed on the Card Payments page.");
    }
  }, [amount, description, driverId, driverName, charge, follow, markApplied, onSuccess]);

  useEffect(() => {
    alive.current = true;
    if (!started.current) {
      started.current = true;
      void run();
    }
    return () => {
      alive.current = false;
    };
  }, [run]);

  const busy = phase === "sending" || phase === "waiting";

  const view = (
    <div className="fixed inset-0 z-[110] flex items-end justify-center bg-black/75 backdrop-blur-sm sm:items-center sm:p-4">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="teya-title"
        className="vch-sheet w-full max-w-sm rounded-t-3xl border border-white/15 bg-[#10141d] p-6 text-center shadow-2xl sm:rounded-2xl"
      >
        <div className="flex items-center justify-between">
          <h2 id="teya-title" className="flex items-center gap-2 text-sm font-bold text-white">
            <CreditCard className="h-4 w-4 text-[#ff8a3d]" /> Card machine
          </h2>
          {!busy && (
            <button type="button" aria-label="Close" onClick={() => onClose(phase === "success")} className="text-[#8b95a8] hover:text-white">
              <X className="h-5 w-5" />
            </button>
          )}
        </div>

        <div className="mt-5 text-3xl font-extrabold tracking-tight text-white">{gbp(Math.round(amount * 100))}</div>
        <div className="mt-1 truncate text-xs text-[#8b95a8]">
          {description}
          {driverName ? ` · ${driverName}` : ""}
        </div>

        <div className="my-6 grid place-items-center" aria-live="polite">
          {busy ? (
            <div className="relative grid h-20 w-20 place-items-center">
              <span className="absolute inset-0 animate-ping rounded-full bg-[#ff6a00]/20 motion-reduce:hidden" />
              <span className="relative grid h-16 w-16 place-items-center rounded-full bg-[#ff6a00]/15 text-[#ff8a3d]">
                <CreditCard className="h-8 w-8" />
              </span>
            </div>
          ) : phase === "success" ? (
            <CheckCircle2 className="vch-pop h-16 w-16 text-emerald-400" />
          ) : (
            <XCircle className="vch-pop h-16 w-16 text-red-400" />
          )}
          <p className="mt-4 text-sm font-semibold text-white">
            {phase === "success"
              ? "Payment approved"
              : phase === "failed"
                ? "Payment not taken"
                : phase === "cancelled"
                  ? "Payment cancelled"
                  : phase === "error"
                    ? "Something went wrong"
                    : message}
          </p>
          {phase === "success" && (
            <p className="mt-1 text-xs text-emerald-300">
              {card.brand ? `${card.brand} ` : ""}
              {card.last4 ? `•••• ${card.last4}` : ""}
              {card.auth ? ` · auth ${card.auth}` : ""}
            </p>
          )}
          {error && <p className="mt-2 text-xs text-red-300">{error}</p>}
          {recordError && <p className="mt-2 text-xs text-amber-200">{recordError}</p>}
        </div>

        <div className="flex justify-center gap-2">
          {phase === "waiting" && (
            <button
              type="button"
              disabled={cancelling}
              onClick={async () => {
                if (!idRef.current) return;
                setCancelling(true);
                const r = await cancel({ data: { id: idRef.current } });
                setCancelling(false);
                if (!r.ok) setError(r.error);
                else setMessage("Cancelling… (only works before a card is presented)");
              }}
              className="rounded-lg border border-white/15 px-4 py-2 text-xs font-semibold text-white hover:bg-white/10 disabled:opacity-50"
            >
              {cancelling ? "Cancelling…" : "Cancel payment"}
            </button>
          )}
          {(phase === "failed" || phase === "cancelled" || phase === "error") && (
            <button
              type="button"
              onClick={() => void run()}
              className="vch-press inline-flex items-center gap-1.5 rounded-lg bg-[#ff6a00] px-4 py-2 text-xs font-bold text-white hover:bg-[#e05d00]"
            >
              <RefreshCw className="h-3.5 w-3.5" /> Try again
            </button>
          )}
          {!busy && (
            <button
              type="button"
              onClick={() => onClose(phase === "success")}
              className="rounded-lg border border-white/15 px-4 py-2 text-xs font-semibold text-white hover:bg-white/10"
            >
              {phase === "success" ? "Done" : "Close"}
            </button>
          )}
        </div>
      </div>
    </div>
  );
  // Drawn at the top of the page so the sidebar can't sit over it.
  return typeof document !== "undefined" ? createPortal(view, document.body) : view;
}

/** Pair / show / unpair the card machine. */
export function TeyaConnectionCard({ status, onChanged }: { status: Status | null; onChanged: () => void }) {
  const start = useServerFn(teyaStartPairingFn);
  const wait = useServerFn(teyaWaitPairingFn);
  const unpair = useServerFn(teyaUnpairFn);
  const [label, setLabel] = useState("VCH office");
  const [code, setCode] = useState<{ userCode: string; expiresAt: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const pair = async () => {
    setBusy(true);
    setError(null);
    setNote(null);
    const s = await start({ data: { label } });
    if (!s.ok) {
      setBusy(false);
      setError(s.error);
      return;
    }
    setCode({ userCode: s.userCode, expiresAt: s.expiresAt });
    while (alive.current && Date.now() < new Date(s.expiresAt).getTime() + 5000) {
      const w = await wait({ data: { pairingId: s.pairingId, label } });
      if (!w.ok) {
        setError(w.error);
        break;
      }
      if (w.status === "PAIRED") {
        setNote(`Paired with card machine ${"terminalId" in w ? w.terminalId : ""}.`);
        onChanged();
        break;
      }
      if (w.status === "EXPIRED" || w.status === "CANCELLED") {
        setError(w.status === "EXPIRED" ? "The code expired before it was entered. Try again." : "Teya cancelled the pairing. Try again.");
        break;
      }
    }
    setCode(null);
    setBusy(false);
  };

  const conn = status?.connection;
  return (
    <div className="rounded-2xl border border-white/10 bg-[#10141d] p-4 sm:p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="flex items-center gap-2 text-sm font-bold text-white">
            <Link2 className="h-4 w-4 text-[#ff8a3d]" /> Teya card machine
          </h2>
          <p className="mt-1 text-xs text-[#8b95a8]">
            {!status
              ? "Checking…"
              : !status.configured
                ? "Not set up yet: add the Teya partner keys to the app's secrets (see the setup steps)."
                : !status.tablesReady
                  ? "Run the card machine SQL in Supabase first (supabase/manual/2026-12-05-teya-card-machine.sql)."
                  : conn
                    ? `Paired: ${conn.label || "card machine"} · terminal ${conn.terminalId} · ${conn.environment === "production" ? "live" : "Teya test mode"}`
                    : "No card machine paired yet."}
          </p>
          {conn?.envMismatch && (
            <p className="mt-1 text-xs text-amber-200">
              This machine was paired in {conn.environment} but the CRM is now set to {status?.environment}. Pair it again.
            </p>
          )}
        </div>
        {status?.configured && status.tablesReady && !code && (
          <div className="flex items-center gap-2">
            {conn && (
              <button
                type="button"
                onClick={async () => {
                  if (!confirm("Unpair this card machine? You can pair it again any time.")) return;
                  await unpair();
                  onChanged();
                }}
                className="inline-flex items-center gap-1.5 rounded-lg border border-white/15 px-3 py-2 text-xs font-semibold text-[#c9d1dc] hover:bg-white/10"
              >
                <Unlink className="h-3.5 w-3.5" /> Unpair
              </button>
            )}
            <button
              type="button"
              disabled={busy}
              onClick={pair}
              className="vch-press inline-flex items-center gap-1.5 rounded-lg bg-[#ff6a00] px-3 py-2 text-xs font-bold text-white hover:bg-[#e05d00] disabled:opacity-50"
            >
              {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Link2 className="h-3.5 w-3.5" />}
              {conn ? "Pair a different machine" : "Pair card machine"}
            </button>
          </div>
        )}
      </div>

      {status?.configured && status.tablesReady && !conn && !code && (
        <label className="mt-3 block max-w-xs text-[11px] font-semibold text-[#c9d1dc]">
          Name for this till (optional)
          <input
            value={label}
            maxLength={60}
            onChange={(e) => setLabel(e.target.value)}
            className="mt-1 w-full rounded-lg border border-white/15 bg-[#142131] px-3 py-2 text-sm text-white focus:border-[#ff6a00] focus:outline-none"
          />
        </label>
      )}

      {code && (
        <div className="vch-enter mt-4 rounded-xl border border-[#ff6a00]/30 bg-[#ff6a00]/[0.06] p-4 text-center">
          <p className="text-xs text-[#c9d1dc]">On the Teya card machine: Menu → POS integrations → turn on Integrated mode → Enter pairing code</p>
          <div className="mt-3 font-mono text-4xl font-extrabold tracking-[0.35em] text-white" aria-label={`Pairing code ${code.userCode.split("").join(" ")}`}>
            {code.userCode}
          </div>
          <p className="mt-2 inline-flex items-center gap-1.5 text-xs text-[#8b95a8]">
            <Loader2 className="h-3.5 w-3.5 animate-spin" /> Waiting for the code to be entered · expires{" "}
            {new Date(code.expiresAt).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}
          </p>
        </div>
      )}
      {error && <p className="mt-3 rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-200">{error}</p>}
      {note && <p className="mt-3 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-200">{note}</p>}
    </div>
  );
}

type PaymentRow = {
  id: string;
  merchant_reference: string;
  driver_id: string | null;
  driver_name: string | null;
  description: string | null;
  amount_pence: number;
  status: string;
  status_reason: string | null;
  card_brand: string | null;
  card_last4: string | null;
  auth_code: string | null;
  applied_at: string | null;
  created_by: string | null;
  created_at: string;
};

/** The "Card Payments" page: pair the machine, take any payment, see every card payment. */
export function CardPaymentsView({
  drivers,
  onRecordForDriver,
  toast,
}: {
  drivers: { id: string; driver_name: string; registration?: string; balance_due?: number }[];
  /** Opens the Paid pop-up for a driver after a card payment (records it in the CRM). */
  onRecordForDriver: (driverId: string, paymentId: string, amountPence: number, after: () => void) => void;
  toast: (m: string, t?: "success" | "error" | "info") => void;
}) {
  const { status, refresh, ready } = useTeyaStatus();
  const list = useServerFn(teyaListPaymentsFn);
  const markApplied = useServerFn(teyaMarkAppliedFn);
  const [rows, setRows] = useState<PaymentRow[]>([]);
  const [listError, setListError] = useState<string | null>(null);
  const [amount, setAmount] = useState("");
  const [description, setDescription] = useState("");
  const [driverId, setDriverId] = useState("");
  const [charging, setCharging] = useState<null | { amount: number; description: string; driverId: string | null; driverName: string | null }>(null);

  const load = useCallback(async () => {
    const r = await list({ data: { limit: 50 } });
    setListError(r.ok ? null : r.error);
    setRows(r.rows as PaymentRow[]);
  }, [list]);
  useEffect(() => {
    void load();
  }, [load]);

  const driver = drivers.find((d) => d.id === driverId);
  const amountNum = Math.round((Number(amount) || 0) * 100) / 100;
  const unrecorded = rows.filter((r) => r.status === "SUCCESSFUL" && !r.applied_at);

  return (
    <div className="space-y-5">
      <div>
        <h1 className="flex items-center gap-2 text-xl font-bold text-white sm:text-2xl">
          <CreditCard className="h-6 w-6 text-[#ff8a3d]" /> Card Payments
        </h1>
        <p className="mt-1 max-w-2xl text-sm text-[#8b95a8]">
          Send an amount straight to your Teya card machine. The driver taps their card and the CRM gets the result
          automatically. Rent can also be charged from the Paid pop-up on the Drivers page.
        </p>
      </div>

      <TeyaConnectionCard status={status} onChanged={refresh} />

      {unrecorded.length > 0 && (
        <div className="rounded-2xl border border-amber-400/40 bg-amber-400/10 p-4 text-xs text-amber-100">
          <b>{unrecorded.length} card payment{unrecorded.length === 1 ? " was" : "s were"} taken but not recorded in the CRM.</b>{" "}
          Record each one below so balances are right.
        </div>
      )}

      {/* Take a payment */}
      <div className="rounded-2xl border border-white/10 bg-[#10141d] p-4 sm:p-5">
        <h2 className="text-sm font-bold text-white">Take a payment</h2>
        <div className="mt-3 grid gap-3 sm:grid-cols-[1fr_1.4fr_1.2fr_auto] sm:items-end">
          <label className="text-[11px] font-semibold text-[#c9d1dc]">
            Amount (£)
            <input
              inputMode="decimal"
              value={amount}
              placeholder="0.00"
              onChange={(e) => setAmount(e.target.value.replace(/[^0-9.]/g, ""))}
              className="mt-1 w-full rounded-lg border border-white/15 bg-[#142131] px-3 py-2.5 text-base font-bold text-white focus:border-[#ff6a00] focus:outline-none"
            />
          </label>
          <label className="text-[11px] font-semibold text-[#c9d1dc]">
            What is it for?
            <input
              value={description}
              maxLength={200}
              placeholder="e.g. Rent, deposit, PCN, repair"
              onChange={(e) => setDescription(e.target.value)}
              className="mt-1 w-full rounded-lg border border-white/15 bg-[#142131] px-3 py-2.5 text-sm text-white focus:border-[#ff6a00] focus:outline-none"
            />
          </label>
          <label className="text-[11px] font-semibold text-[#c9d1dc]">
            Driver (optional)
            <select
              value={driverId}
              onChange={(e) => setDriverId(e.target.value)}
              className="mt-1 w-full rounded-lg border border-white/15 bg-[#142131] px-3 py-2.5 text-sm text-white focus:border-[#ff6a00] focus:outline-none"
            >
              <option value="">No driver (walk-in sale)</option>
              {drivers.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.driver_name}
                  {d.registration ? ` · ${d.registration}` : ""}
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            disabled={!ready || amountNum <= 0 || !description.trim()}
            onClick={() =>
              setCharging({ amount: amountNum, description: description.trim(), driverId: driverId || null, driverName: driver?.driver_name ?? null })
            }
            className="vch-press inline-flex h-[42px] items-center justify-center gap-2 rounded-lg bg-[#ff6a00] px-4 text-sm font-bold text-white hover:bg-[#e05d00] disabled:opacity-40"
          >
            <CreditCard className="h-4 w-4" /> Charge {amountNum > 0 ? gbp(Math.round(amountNum * 100)) : ""}
          </button>
        </div>
        {driverId && (
          <p className="mt-2 text-[11px] text-[#8b95a8]">
            Paying rent? Use <b>Paid</b> on the Drivers page and choose "Charge on card machine": that settles the rent too.
            Payments taken here for a driver are listed below to record.
          </p>
        )}
        {!ready && status?.connection === null && status?.configured && (
          <p className="mt-2 text-[11px] text-amber-200">Pair the card machine above first.</p>
        )}
      </div>

      {/* History */}
      <div className="rounded-2xl border border-white/10 bg-[#10141d] p-4 sm:p-5">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-bold text-white">Recent card payments</h2>
          <button type="button" onClick={() => void load()} className="inline-flex items-center gap-1 text-xs text-[#8b95a8] hover:text-white">
            <RefreshCw className="h-3.5 w-3.5" /> Refresh
          </button>
        </div>
        {listError && <p className="mt-2 text-xs text-amber-200">{listError}</p>}
        {rows.length === 0 && !listError ? (
          <p className="mt-3 text-xs text-[#8b95a8]">No card payments yet.</p>
        ) : (
          <ul className="mt-3 divide-y divide-white/5">
            {rows.map((r) => {
              const ok = r.status === "SUCCESSFUL";
              return (
                <li key={r.id} className="flex flex-wrap items-center justify-between gap-2 py-2.5 text-xs">
                  <div className="min-w-0">
                    <div className="truncate font-semibold text-white">
                      {gbp(r.amount_pence)} · {r.description}
                      {r.driver_name ? ` · ${r.driver_name}` : ""}
                    </div>
                    <div className="text-[11px] text-[#8b95a8]">
                      {new Date(r.created_at).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })} ·{" "}
                      {r.merchant_reference}
                      {r.card_last4 ? ` · ${r.card_brand ?? "Card"} •••• ${r.card_last4}` : ""}
                      {r.created_by ? ` · ${r.created_by}` : ""}
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <span
                      className={`rounded px-1.5 py-0.5 text-[10px] font-bold ${
                        ok ? "bg-emerald-500/15 text-emerald-300" : r.status === "FAILED" || r.status === "CANCELLED" ? "bg-red-500/15 text-red-300" : "bg-white/10 text-[#c9d1dc]"
                      }`}
                    >
                      {ok ? "Paid" : r.status === "IN_PROGRESS" || r.status === "NEW" ? "In progress" : r.status.charAt(0) + r.status.slice(1).toLowerCase()}
                    </span>
                    {ok && !r.applied_at && (
                      <>
                        {r.driver_id && (
                          <button
                            type="button"
                            onClick={() => onRecordForDriver(r.driver_id!, r.id, r.amount_pence, () => void load())}
                            className="rounded-md bg-amber-400/20 px-2 py-1 text-[11px] font-bold text-amber-100 hover:bg-amber-400/30"
                          >
                            Record for driver
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={async () => {
                            await markApplied({ data: { id: r.id } });
                            toast("Marked as recorded", "info");
                            void load();
                          }}
                          className="rounded-md border border-white/15 px-2 py-1 text-[11px] font-semibold text-[#c9d1dc] hover:bg-white/10"
                        >
                          Mark recorded
                        </button>
                      </>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {charging && (
        <TeyaChargeDialog
          amount={charging.amount}
          description={charging.description}
          driverId={charging.driverId}
          driverName={charging.driverName}
          // A walk-in sale needs nothing else in the CRM; a driver payment is recorded via Paid.
          onSuccess={charging.driverId ? undefined : async () => {}}
          onClose={(paid) => {
            setCharging(null);
            if (paid) {
              toast(`Card payment of ${gbp(Math.round(charging.amount * 100))} taken`);
              setAmount("");
              setDescription("");
            }
            void load();
          }}
        />
      )}
    </div>
  );
}
