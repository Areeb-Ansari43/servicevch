import { getRuntimeEnv } from "@/integrations/supabase/config";

/**
 * Fetch a driving licence file from Google Drive with a service account, so it can go through
 * the same licence reader as an upload.
 *
 * Settings (server-side secret, never in browser code or the repo):
 *   GOOGLE_SERVICE_ACCOUNT_JSON  the service account's JSON key file, pasted whole
 *                                (or base64 of it). Scope used: drive.readonly.
 * The folder holding the licences is shared with the service account's email as Viewer; the
 * files never need to be public.
 *
 * Security:
 *   - only drive.google.com file links are accepted, and the pasted URL itself is never
 *     fetched: only the extracted file ID is used, against the Drive API
 *   - JPG, PNG, WebP and PDF only, 10 MB at most, checked from the file's real bytes
 *   - nothing about the file (name, ID, contents) or the licence is logged
 */

export const MAX_BYTES = 10 * 1024 * 1024;
const DRIVE_SCOPE = "https://www.googleapis.com/auth/drive.readonly";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const DRIVE_FILES = "https://www.googleapis.com/drive/v3/files";

export type DriveErrorCode =
  | "invalid_link"
  | "not_configured"
  | "not_shared"
  | "drive_api_disabled"
  | "wrong_type"
  | "too_large"
  | "drive_error";

export class DriveLicenceError extends Error {
  constructor(
    public code: DriveErrorCode,
    message: string,
  ) {
    super(message);
  }
}

const FRIENDLY: Record<DriveErrorCode, string> = {
  invalid_link:
    "That isn't a Google Drive file link. Use the file's Share link, e.g. https://drive.google.com/file/d/…/view",
  not_configured: "Google Drive isn't connected yet (the service account secret is missing). Upload the file instead.",
  not_shared:
    "The CRM can't open that file. Share the licence (or its folder) with the service account's email as Viewer, then try again.",
  drive_api_disabled: "The Google Drive API isn't turned on for the service account's Google Cloud project.",
  wrong_type: "That file type isn't supported. Use a JPG, PNG, WebP or PDF of the licence.",
  too_large: "That file is over 10 MB. Use a smaller photo or PDF.",
  drive_error: "Google Drive didn't respond properly. Please try again in a moment.",
};

const fail = (code: DriveErrorCode, message = FRIENDLY[code]): never => {
  throw new DriveLicenceError(code, message);
};

/* ---------------- Link → file ID ---------------- */

const ID = /^[A-Za-z0-9_-]{10,200}$/;

/**
 * Extracts the file ID from a drive.google.com link. Accepts
 *   https://drive.google.com/file/d/ID/view?usp=sharing   (also /file/u/0/d/ID/...)
 *   https://drive.google.com/open?id=ID
 *   https://drive.google.com/uc?id=ID&export=download
 * Anything else (other hosts, folders, docs.google.com, plain IDs) returns null.
 */
export function extractDriveFileId(input: string): string | null {
  let url: URL;
  try {
    url = new URL(String(input ?? "").trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.hostname.toLowerCase() !== "drive.google.com") return null;
  if (url.username || url.password || (url.port && url.port !== "443")) return null;
  const path = url.pathname;
  const m = path.match(/^\/file(?:\/u\/\d+)?\/d\/([^/]+)(?:\/.*)?$/);
  const candidate = m ? m[1] : /^\/(?:open|uc)\/?$/.test(path) ? url.searchParams.get("id") : null;
  return candidate && ID.test(candidate) ? candidate : null;
}

/* ---------------- Real file type from the first bytes ---------------- */

export type LicenceMime = "image/jpeg" | "image/png" | "image/webp" | "application/pdf";

export function sniffMime(bytes: Uint8Array): LicenceMime | null {
  const b = bytes;
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a)
    return "image/png";
  if (b.length >= 12 && String.fromCharCode(...b.slice(0, 4)) === "RIFF" && String.fromCharCode(...b.slice(8, 12)) === "WEBP")
    return "image/webp";
  if (b.length >= 5 && String.fromCharCode(...b.slice(0, 5)) === "%PDF-") return "application/pdf";
  return null;
}

const ALLOWED_DECLARED = /^(image\/(jpeg|jpg|pjpeg|png|webp)|application\/pdf)$/i;

/* ---------------- Service account access token (JWT bearer, RS256) ---------------- */

type ServiceAccount = { client_email: string; private_key: string; token_uri?: string };

export function serviceAccount(): ServiceAccount | null {
  const raw = (getRuntimeEnv("GOOGLE_SERVICE_ACCOUNT_JSON") ?? "").trim();
  if (!raw) return null;
  try {
    const text = raw.startsWith("{") ? raw : atob(raw);
    const j = JSON.parse(text) as ServiceAccount;
    if (!j.client_email || !j.private_key) return null;
    return j;
  } catch {
    return null;
  }
}

const b64url = (data: Uint8Array | string) => {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  let s = "";
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

async function importKey(pem: string): Promise<CryptoKey> {
  const body = pem
    .replace(/\\n/g, "\n")
    .replace(/-----(BEGIN|END) PRIVATE KEY-----/g, "")
    .replace(/\s+/g, "");
  const der = Uint8Array.from(atob(body), (c) => c.charCodeAt(0));
  return crypto.subtle.importKey("pkcs8", der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
}

let cached: { token: string; until: number; email: string } | null = null;

export function forgetDriveToken() {
  cached = null;
}

async function accessToken(sa: ServiceAccount): Promise<string> {
  if (cached && cached.email === sa.client_email && cached.until > Date.now()) return cached.token;
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = b64url(
    JSON.stringify({ iss: sa.client_email, scope: DRIVE_SCOPE, aud: TOKEN_URL, iat: now, exp: now + 3600 }),
  );
  let key: CryptoKey;
  try {
    key = await importKey(sa.private_key);
  } catch {
    return fail("not_configured", "The Google service account key in the settings can't be read. Paste the whole JSON key again.");
  }
  const sig = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(`${header}.${claims}`)));
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: `${header}.${claims}.${b64url(sig)}`,
    }),
    signal: AbortSignal.timeout(15000),
  }).catch(() => null);
  if (!res) return fail("drive_error");
  if (!res.ok) {
    console.warn(`[drive-licence] service account sign-in -> ${res.status}`);
    return fail("not_configured", "Google refused the service account key. Check the secret is the current JSON key.");
  }
  const j = (await res.json()) as { access_token?: string; expires_in?: number };
  if (!j.access_token) return fail("drive_error");
  cached = { token: j.access_token, until: Date.now() + (j.expires_in ?? 3600) * 900, email: sa.client_email };
  return j.access_token;
}

/** Maps a Drive API error response to one of our codes (status and Google's reason only). */
async function driveFailure(res: Response, step: string): Promise<never> {
  let reason = "";
  try {
    const j = await res.json();
    reason = String(j?.error?.errors?.[0]?.reason ?? j?.error?.status ?? "");
  } catch {
    /* not JSON */
  }
  console.warn(`[drive-licence] ${step} -> ${res.status}${reason ? ` ${reason}` : ""}`);
  if (res.status === 404) return fail("not_shared");
  if (res.status === 403 && /accessNotConfigured|SERVICE_DISABLED/i.test(reason)) return fail("drive_api_disabled");
  if (res.status === 403 && /cannotDownloadAbusiveFile|fileNotDownloadable/i.test(reason)) return fail("wrong_type");
  if (res.status === 401 || res.status === 403) return fail("not_shared");
  return fail("drive_error");
}

/** Reads a response body, stopping as soon as it passes `max` bytes. */
async function readCapped(res: Response, max: number): Promise<Uint8Array> {
  if (!res.body) {
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.length > max) fail("too_large");
    return buf;
  }
  const reader = res.body.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > max) {
      await reader.cancel().catch(() => {});
      fail("too_large");
    }
    parts.push(value);
  }
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

export type DriveFile = {
  bytes: Uint8Array;
  mimeType: LicenceMime;
  name: string;
  /** Folder names above the file, top first, e.g. ["E-CLASS", "BD20 XPU", "Previous Driver"]. */
  folders: string[];
  /** A UK number plate found in those folder names (nearest folder first), e.g. "BD20XPU". */
  vehicleReg: string | null;
};

/** Current-style UK plate (AB12 CDE) as a whole word in a folder name (exported for tests). */
export function regFromFolders(folders: string[]): string | null {
  for (let i = folders.length - 1; i >= 0; i--) {
    const m = folders[i].toUpperCase().match(/(?:^|[^A-Z0-9])([A-Z]{2}\d{2})\s?([A-Z]{3})(?=$|[^A-Z0-9])/);
    if (m) return m[1] + m[2];
  }
  return null;
}

/**
 * Walks up from the file's folder and collects folder names (at most 6 levels). Stops quietly
 * at the first folder the service account can't see, so a missing name never blocks the read.
 */
async function folderTrail(firstParent: string | undefined, auth: Record<string, string>): Promise<string[]> {
  const names: string[] = [];
  let next = firstParent;
  for (let i = 0; next && i < 6; i++) {
    const res = await fetch(`${DRIVE_FILES}/${encodeURIComponent(next)}?fields=name,parents&supportsAllDrives=true`, {
      headers: auth,
      signal: AbortSignal.timeout(8000),
    }).catch(() => null);
    if (!res || !res.ok) break;
    const j = (await res.json().catch(() => ({}))) as { name?: string; parents?: string[] };
    if (!j.name) break;
    names.unshift(j.name.slice(0, 120));
    next = j.parents?.[0];
  }
  // Drive's top-level labels aren't useful in the path.
  return names.filter((n) => !/^(my drive|computers)$/i.test(n));
}

/** Downloads a licence file from Drive by link, with every check applied. */
export async function fetchLicenceFromDrive(link: string): Promise<DriveFile> {
  const id = extractDriveFileId(link);
  if (!id) return fail("invalid_link");
  const sa = serviceAccount();
  if (!sa) return fail("not_configured");
  const token = await accessToken(sa);
  const auth = { Authorization: `Bearer ${token}` };
  const fileUrl = `${DRIVE_FILES}/${encodeURIComponent(id)}`;

  // 1. Details first: type and size before downloading anything.
  const metaRes = await fetch(`${fileUrl}?fields=id,name,mimeType,size,parents&supportsAllDrives=true`, {
    headers: auth,
    signal: AbortSignal.timeout(15000),
  }).catch(() => null);
  if (!metaRes) return fail("drive_error");
  if (!metaRes.ok) return driveFailure(metaRes, "file details");
  const meta = (await metaRes.json()) as { name?: string; mimeType?: string; size?: string; parents?: string[] };
  if (!meta.mimeType || !ALLOWED_DECLARED.test(meta.mimeType)) return fail("wrong_type");
  if (meta.size && Number(meta.size) > MAX_BYTES) return fail("too_large");

  // 2. Download, capped at 10 MB even if the size above was missing or wrong.
  const dataRes = await fetch(`${fileUrl}?alt=media&supportsAllDrives=true`, {
    headers: auth,
    signal: AbortSignal.timeout(30000),
  }).catch(() => null);
  if (!dataRes) return fail("drive_error");
  if (!dataRes.ok) return driveFailure(dataRes, "download");
  const bytes = await readCapped(dataRes, MAX_BYTES);

  // 3. The real type comes from the bytes, not the name or Drive's label.
  const real = sniffMime(bytes);
  if (!real) return fail("wrong_type");
  // 4. Folder names (they usually include the car's plate). Never logged.
  const folders = await folderTrail(meta.parents?.[0], auth);
  return { bytes, mimeType: real, name: meta.name || "licence", folders, vehicleReg: regFromFolders(folders) };
}

export function toDataUrl(bytes: Uint8Array, mime: string): string {
  let s = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) s += String.fromCharCode(...bytes.subarray(i, i + chunk));
  return `data:${mime};base64,${btoa(s)}`;
}

export const driveErrorMessage = (code: DriveErrorCode) => FRIENDLY[code];

/**
 * The whole "Paste Google Drive link" step: fetch the file, then read it with the same licence
 * reader as an upload. Returns what the Add Driver form needs; never throws.
 */
export async function readLicenceFromDriveLink(link: string) {
  try {
    const file = await fetchLicenceFromDrive(link);
    const dataUrl = toDataUrl(file.bytes, file.mimeType);
    const { readDrivingLicence } = await import("@/lib/licence-reader.server");
    const read = await readDrivingLicence(dataUrl);
    // A small image comes back for the thumbnail; big files and PDFs don't (keeps the reply light).
    const preview = file.mimeType !== "application/pdf" && file.bytes.length <= 2 * 1024 * 1024 ? dataUrl : null;
    if (!read.ok) {
      return {
        ok: false as const,
        code: "unreadable" as const,
        error: read.error || "The licence on that file couldn't be read. Try a clearer photo of the front.",
        preview,
        fileName: file.name,
        folders: file.folders,
        vehicleReg: file.vehicleReg,
      };
    }
    return { ok: true as const, read, preview, fileName: file.name, folders: file.folders, vehicleReg: file.vehicleReg };
  } catch (err) {
    if (err instanceof DriveLicenceError) return { ok: false as const, code: err.code, error: err.message };
    console.warn("[drive-licence] unexpected failure");
    return { ok: false as const, code: "drive_error" as const, error: FRIENDLY.drive_error };
  }
}
