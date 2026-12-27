import { useCallback, useRef, useState } from "react";
import { useServerFn } from "@tanstack/react-start";
import { readDrivingLicenceFn, readDrivingLicenceFromDriveFn } from "@/lib/licence.functions";
import type { LicenceReadResult } from "@/lib/driving-licence";

export type LicenceValues = {
  fullName: string | null;
  expiryDate: string | null;
  licenceNumber: string | null;
  /** Fields staff should double-check ("check"), keyed by field. */
  check: { fullName: boolean; expiryDate: boolean; licenceNumber: boolean };
  /** Number plate found in the Google Drive folder names (Drive links only), e.g. "BD20XPU". */
  vehicleReg?: string | null;
};

const MAX_BYTES = 9 * 1024 * 1024;

/** Big phone photos are scaled to 1600px (sharp enough for the small print) to upload fast. */
export function fileToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("Could not read the file"));
    reader.onload = () => {
      const original = String(reader.result);
      if (!file.type.startsWith("image/") || /heic|heif/i.test(file.type)) return resolve(original);
      const img = new Image();
      img.onload = () => {
        const max = 1600;
        const scale = Math.min(1, max / Math.max(img.width, img.height));
        if (scale === 1 && file.size < 3 * 1024 * 1024) return resolve(original);
        const canvas = document.createElement("canvas");
        canvas.width = Math.round(img.width * scale);
        canvas.height = Math.round(img.height * scale);
        canvas.getContext("2d")!.drawImage(img, 0, 0, canvas.width, canvas.height);
        resolve(canvas.toDataURL("image/jpeg", 0.88));
      };
      img.onerror = () => resolve(original);
      img.src = original;
    };
    reader.readAsDataURL(file);
  });
}

const fmtDate = (ymd: string) => ymd.split("-").reverse().join("/");

/**
 * "Drop a driving licence" box: reads the full name, expiry date (4b) and licence number (5)
 * and hands them to the form. Staff can still edit every field; anything the checks doubt is
 * marked "Check".
 */
export function LicenceScanner({ onRead }: { onRead: (v: LicenceValues) => void }) {
  const readFn = useServerFn(readDrivingLicenceFn);
  const driveFn = useServerFn(readDrivingLicenceFromDriveFn);
  const [link, setLink] = useState("");
  const [fetching, setFetching] = useState(false);
  const [folders, setFolders] = useState<string[] | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [dragging, setDragging] = useState(false);
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<string | null>(null);
  const [fileName, setFileName] = useState<string>("");
  const [result, setResult] = useState<LicenceReadResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  const handleFile = useCallback(
    async (file: File | undefined | null) => {
      if (!file) return;
      setError(null);
      setResult(null);
      if (
        !/^image\//.test(file.type) &&
        file.type !== "application/pdf" &&
        !/\.(heic|heif)$/i.test(file.name)
      ) {
        setError("Please use a photo or PDF of the licence.");
        return;
      }
      if (file.size > MAX_BYTES * 2) {
        setError("That file is too large. Please use a photo under 18 MB.");
        return;
      }
      setFileName(file.name);
      setFolders(null);
      setBusy(true);
      try {
        let dataUrl = await fileToDataUrl(file);
        if (/\.(heic|heif)$/i.test(file.name) && !/^data:image\/hei[cf]/i.test(dataUrl)) {
          dataUrl = dataUrl.replace(/^data:[^;]*;/, "data:image/heic;");
        }
        setPreview(file.type.startsWith("image/") ? dataUrl : null);
        if (dataUrl.length > 12_400_000)
          throw new Error("That file is too large to read. Please use a smaller photo.");
        const res = (await readFn({ data: { file: dataUrl } })) as LicenceReadResult | undefined;
        applyResult(res);
      } catch (err) {
        setError(
          (err instanceof Error && err.message) ||
            "The licence couldn't be read. Please try again or type the details in.",
        );
      } finally {
        setBusy(false);
      }
    },
    [onRead, readFn],
  );

  /** Same handling for an upload and a Drive link: show the read, then fill the form. */
  function applyResult(res: LicenceReadResult | undefined, extra: { vehicleReg?: string | null } = {}) {
    if (!res || typeof res !== "object" || !res.fullName) {
      throw new Error(
        "The licence reader didn't answer (server error). Please try again or type the details in.",
      );
    }
    setResult(res);
    if (!res.ok) {
      setError(res.error || "Nothing could be read. Please try a clearer photo.");
      return;
    }
    onRead({
      fullName: res.fullName.value,
      expiryDate: res.expiryDate.value,
      licenceNumber: res.licenceNumber.value,
      check: {
        fullName: res.fullName.confidence !== "high",
        expiryDate: res.expiryDate.confidence !== "high",
        licenceNumber: res.licenceNumber.confidence !== "high",
      },
      vehicleReg: extra.vehicleReg ?? null,
    });
  }

  /** "Paste Google Drive link": the server fetches the file and reads it. Nothing is saved. */
  const fetchFromDrive = async () => {
    const value = link.trim();
    if (!value || busy || fetching) return;
    setError(null);
    // Quick check before asking the server (the server checks again).
    if (!/^https:\/\/drive\.google\.com\//i.test(value)) {
      setError("That isn't a Google Drive file link. Use the file's Share link, e.g. https://drive.google.com/file/d/…/view");
      return;
    }
    setFetching(true);
    setBusy(true);
    setResult(null);
    setFolders(null);
    setFileName("Google Drive file");
    try {
      const res = await driveFn({ data: { link: value } });
      if ("preview" in res) setPreview(res.preview ?? null);
      if ("fileName" in res && res.fileName) setFileName(res.fileName);
      if ("folders" in res && res.folders?.length) setFolders(res.folders);
      if (!res.ok) {
        setError(res.error);
        return;
      }
      applyResult(res.read as LicenceReadResult, { vehicleReg: res.vehicleReg ?? null });
      setLink("");
    } catch {
      setError("Couldn't reach the server. Check your connection and try again.");
    } finally {
      setFetching(false);
      setBusy(false);
    }
  };

  const badge = (c: "high" | "check" | "missing") =>
    c === "high" ? (
      <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-bold text-emerald-300">
        Read ✓
      </span>
    ) : c === "check" ? (
      <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-bold text-amber-300">
        Check
      </span>
    ) : (
      <span className="rounded bg-white/10 px-1.5 py-0.5 text-[10px] font-bold text-[#8b95a8]">
        Not found
      </span>
    );

  return (
    <div className="space-y-2">
      <div
        role="button"
        tabIndex={0}
        aria-label="Drop a driving licence to fill in the details"
        onClick={() => !busy && inputRef.current?.click()}
        onKeyDown={(e) => {
          if ((e.key === "Enter" || e.key === " ") && !busy) {
            e.preventDefault();
            inputRef.current?.click();
          }
        }}
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragging(false);
          if (!busy) handleFile(e.dataTransfer.files?.[0]);
        }}
        className={`flex cursor-pointer items-center gap-3 rounded-xl border-2 border-dashed p-3 transition-colors ${
          dragging
            ? "border-[#ff6a00] bg-[#ff6a00]/10"
            : "border-[#ff6a00]/40 bg-[#ff6a00]/[0.04] hover:bg-[#ff6a00]/10"
        }`}
      >
        <input
          ref={inputRef}
          type="file"
          accept="image/*,application/pdf,.heic,.heif"
          className="hidden"
          onChange={(e) => {
            handleFile(e.target.files?.[0]);
            e.target.value = "";
          }}
        />
        {preview ? (
          <img
            src={preview}
            alt="Licence"
            className="h-14 w-20 shrink-0 rounded-md object-cover ring-1 ring-white/15"
          />
        ) : (
          <div className="grid h-14 w-20 shrink-0 place-items-center rounded-md bg-[#ff6a00]/15 text-2xl">
            🪪
          </div>
        )}
        <div className="min-w-0 flex-1">
          <div className="text-sm font-bold text-white">
            {fetching
              ? "Fetching from Google Drive…"
              : busy
                ? "Reading licence…"
                : result?.ok
                ? "Licence read. Check the details below"
                : "Drop a driving licence here"}
          </div>
          <div className="truncate text-[11px] text-[#8b95a8]">
            {busy
              ? fileName
              : "Fills in the full name, expiry date and licence number. Tap to take a photo or choose a file."}
          </div>
        </div>
        {busy ? (
          <span className="h-5 w-5 shrink-0 animate-spin rounded-full border-2 border-[#ff6a00] border-t-transparent" />
        ) : result ? (
          <span className="shrink-0 text-[11px] font-semibold text-[#ff8a3d]">Read another</span>
        ) : null}
      </div>

      {/* Or paste a Google Drive link (read by the server with the CRM's service account) */}
      <div className="rounded-xl border border-white/10 bg-black/20 p-2.5">
        <label htmlFor="licence-drive-link" className="flex items-center gap-1.5 text-[11px] font-semibold text-[#c9d1dc]">
          <svg viewBox="0 0 24 24" className="h-3.5 w-3.5 text-[#ff8a3d]" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
            <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
          </svg>
          Or paste a Google Drive link
        </label>
        <div className="mt-1.5 flex flex-col gap-2 sm:flex-row">
          <input
            id="licence-drive-link"
            type="url"
            inputMode="url"
            autoComplete="off"
            spellCheck={false}
            value={link}
            disabled={busy}
            onChange={(e) => setLink(e.target.value)}
            onKeyDown={(e) => {
              // This box sits inside the Add Driver form: Enter fetches the licence, never saves the driver.
              if (e.key === "Enter") {
                e.preventDefault();
                void fetchFromDrive();
              }
            }}
            placeholder="https://drive.google.com/file/d/…/view"
            className="min-w-0 flex-1 rounded-lg border border-white/15 bg-[#142131] px-3 py-2.5 text-[16px] text-white placeholder:text-[#5b6478] focus:border-[#ff6a00] focus:outline-none focus:ring-2 focus:ring-[#ff6a00]/30 disabled:opacity-60 sm:text-sm"
          />
          <button
            type="button"
            onClick={() => void fetchFromDrive()}
            disabled={busy || !link.trim()}
            className="vch-press inline-flex h-[42px] shrink-0 items-center justify-center gap-2 rounded-lg bg-[#ff6a00] px-4 text-sm font-bold text-white hover:bg-[#e05d00] disabled:opacity-40"
          >
            {fetching ? (
              <>
                <span className="h-4 w-4 animate-spin rounded-full border-2 border-white border-t-transparent" /> Fetching…
              </>
            ) : (
              "Fetch licence"
            )}
          </button>
        </div>
        {folders ? (
          <p className="mt-1.5 flex min-w-0 items-center gap-1.5 text-[11px] text-[#c9d1dc]" title={folders.join(" › ")}>
            <svg viewBox="0 0 24 24" className="h-3.5 w-3.5 shrink-0 text-[#ff8a3d]" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
            </svg>
            <span className="truncate">Folder: {folders.join(" › ")}</span>
          </p>
        ) : (
          <p className="mt-1.5 text-[10px] text-[#8b95a8]">
            The file must be shared with the CRM's Google account. JPG, PNG, WebP or PDF, up to 10 MB.
          </p>
        )}
      </div>

      {error && (
        <div role="alert" className="rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-[12px] text-red-200">
          {error}
        </div>
      )}

      {result?.ok && (
        <div className="rounded-lg border border-white/10 bg-black/20 p-2.5 text-[12px]">
          <div className="grid gap-1">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[#8b95a8]">Name</span>
              <span className="flex min-w-0 items-center gap-2 font-semibold text-white">
                <span className="truncate">{result.fullName.value ?? "—"}</span>{" "}
                {badge(result.fullName.confidence)}
              </span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-[#8b95a8]">Expiry (4b)</span>
              <span className="flex items-center gap-2 font-semibold text-white">
                {result.expiryDate.value ? fmtDate(result.expiryDate.value) : "—"}{" "}
                {badge(result.expiryDate.confidence)}
              </span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-[#8b95a8]">Licence no. (5)</span>
              <span className="flex min-w-0 items-center gap-2 font-mono font-semibold text-white">
                <span className="truncate">{result.licenceNumber.value ?? "—"}</span>{" "}
                {badge(result.licenceNumber.confidence)}
              </span>
            </div>
          </div>
          {result.warnings.length > 0 && (
            <ul className="mt-2 space-y-0.5 border-t border-white/10 pt-2 text-amber-200">
              {result.warnings.map((w) => (
                <li key={w}>⚠️ {w}</li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
