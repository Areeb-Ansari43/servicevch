import { afterEach, beforeAll, describe, expect, it } from "bun:test";
import {
  DriveLicenceError,
  MAX_BYTES,
  extractDriveFileId,
  fetchLicenceFromDrive,
  forgetDriveToken,
  sniffMime,
} from "./drive-licence.server";

const realFetch = globalThis.fetch;
const ID = "1AbCdEfGhIjKlMnOpQrStUvWxYz012345";
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, 0, 1]);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
const WEBP = new TextEncoder().encode("RIFF\x10\x00\x00\x00WEBPVP8 ");
const PDF = new TextEncoder().encode("%PDF-1.7\n%âãÏÓ");
const HTML = new TextEncoder().encode("<!doctype html><html>");

let saJson = "";
beforeAll(async () => {
  // A throwaway key made for the test: never a real service account.
  const pair = (await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const der = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
  const pem = `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...der)).replace(/(.{64})/g, "$1\n")}\n-----END PRIVATE KEY-----\n`;
  saJson = JSON.stringify({ type: "service_account", client_email: "licence-reader@test-project.iam.gserviceaccount.com", private_key: pem });
});
afterEach(() => {
  globalThis.fetch = realFetch;
  delete process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
  forgetDriveToken();
});

type Call = { url: string; headers: Headers; body: string };
function fakeGoogle(opts: { meta?: Record<string, unknown> | Response; bytes?: Uint8Array; dl?: Response }) {
  process.env.GOOGLE_SERVICE_ACCOUNT_JSON = saJson;
  const calls: Call[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
    calls.push({ url: String(url), headers: new Headers(init.headers), body: String(init.body ?? "") });
    const u = String(url);
    if (u === "https://oauth2.googleapis.com/token")
      return new Response(JSON.stringify({ access_token: "ya29.test", expires_in: 3600 }), { status: 200 });
    if (u.includes("alt=media")) return opts.dl ?? new Response((opts.bytes ?? JPEG) as BodyInit, { status: 200 });
    if (u.startsWith("https://www.googleapis.com/drive/v3/files/"))
      return opts.meta instanceof Response
        ? opts.meta
        : new Response(JSON.stringify(opts.meta ?? { id: ID, name: "dummy-licence.jpg", mimeType: "image/jpeg", size: "12" }), { status: 200 });
    return new Response("unexpected", { status: 500 });
  }) as any;
  return calls;
}
const code = async (p: Promise<unknown>) => {
  try {
    await p;
    return "ok";
  } catch (e) {
    return e instanceof DriveLicenceError ? e.code : `other: ${(e as Error).message}`;
  }
};

describe("Google Drive link → file ID", () => {
  it("accepts the Drive file link formats", () => {
    expect(extractDriveFileId(`https://drive.google.com/file/d/${ID}/view?usp=sharing`)).toBe(ID);
    expect(extractDriveFileId(`https://drive.google.com/file/d/${ID}`)).toBe(ID);
    expect(extractDriveFileId(`https://drive.google.com/file/u/1/d/${ID}/view`)).toBe(ID);
    expect(extractDriveFileId(`https://drive.google.com/open?id=${ID}`)).toBe(ID);
    expect(extractDriveFileId(`https://drive.google.com/uc?id=${ID}&export=download`)).toBe(ID);
    expect(extractDriveFileId(`  https://DRIVE.google.com/open?id=${ID}  `)).toBe(ID);
  });
  it("rejects anything that isn't a drive.google.com file link", () => {
    for (const bad of [
      `http://drive.google.com/file/d/${ID}/view`,
      `https://evil.com/file/d/${ID}/view`,
      `https://drive.google.com.evil.com/file/d/${ID}/view`,
      `https://evil.com/?u=https://drive.google.com/file/d/${ID}`,
      `https://user:pw@drive.google.com/file/d/${ID}/view`,
      `https://drive.google.com:8443/file/d/${ID}/view`,
      `https://docs.google.com/document/d/${ID}/edit`,
      `https://drive.google.com/drive/folders/${ID}`,
      `https://drive.google.com/file/d/../../etc/view`,
      `https://drive.google.com/open?id=bad id`,
      ID,
      "javascript:alert(1)",
      "",
    ])
      expect(extractDriveFileId(bad)).toBeNull();
  });
});

describe("real file type from the bytes", () => {
  it("recognises JPG, PNG, WebP and PDF, and nothing else", () => {
    expect(sniffMime(JPEG)).toBe("image/jpeg");
    expect(sniffMime(PNG)).toBe("image/png");
    expect(sniffMime(WEBP)).toBe("image/webp");
    expect(sniffMime(PDF)).toBe("application/pdf");
    expect(sniffMime(HTML)).toBeNull();
    expect(sniffMime(new Uint8Array([0x47, 0x49, 0x46, 0x38]))).toBeNull(); // GIF
  });
});

describe("fetching a licence from Drive", () => {
  it("signs in as the service account (drive.readonly), then uses only the file ID with the Drive API", async () => {
    const calls = fakeGoogle({});
    const pasted = `https://drive.google.com/file/d/${ID}/view?usp=sharing&x=https://evil.example`;
    const f = await fetchLicenceFromDrive(pasted);
    expect(f.mimeType).toBe("image/jpeg");
    expect(f.name).toBe("dummy-licence.jpg");
    expect(f.bytes.length).toBe(JPEG.length);
    // Never the pasted URL itself, and nothing outside Google's APIs.
    for (const c of calls) {
      expect(c.url.startsWith("https://oauth2.googleapis.com/") || c.url.startsWith("https://www.googleapis.com/drive/v3/files/")).toBe(true);
      expect(c.url).not.toContain("evil");
    }
    const jwt = new URLSearchParams(calls[0].body).get("assertion")!;
    const claims = JSON.parse(atob(jwt.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
    expect(claims.scope).toBe("https://www.googleapis.com/auth/drive.readonly");
    expect(claims.aud).toBe("https://oauth2.googleapis.com/token");
    expect(calls[1].url).toBe(`https://www.googleapis.com/drive/v3/files/${ID}?fields=id,name,mimeType,size,parents&supportsAllDrives=true`);
    expect(calls[1].headers.get("Authorization")).toBe("Bearer ya29.test");
    expect(calls[2].url).toBe(`https://www.googleapis.com/drive/v3/files/${ID}?alt=media&supportsAllDrives=true`);
  });

  it("accepts PNG, WebP and PDF too", async () => {
    for (const [bytes, mime] of [
      [PNG, "image/png"],
      [WEBP, "image/webp"],
      [PDF, "application/pdf"],
    ] as const) {
      forgetDriveToken();
      fakeGoogle({ meta: { name: "f", mimeType: mime, size: String(bytes.length) }, bytes });
      expect((await fetchLicenceFromDrive(`https://drive.google.com/open?id=${ID}`)).mimeType).toBe(mime);
    }
  });

  it("explains each failure", async () => {
    expect(await code(fetchLicenceFromDrive("https://example.com/licence.jpg"))).toBe("invalid_link");
    expect(await code(fetchLicenceFromDrive(`https://drive.google.com/open?id=${ID}`))).toBe("not_configured");

    fakeGoogle({ meta: new Response(JSON.stringify({ error: { errors: [{ reason: "notFound" }] } }), { status: 404 }) });
    expect(await code(fetchLicenceFromDrive(`https://drive.google.com/open?id=${ID}`))).toBe("not_shared");

    fakeGoogle({ meta: new Response(JSON.stringify({ error: { errors: [{ reason: "accessNotConfigured" }] } }), { status: 403 }) });
    expect(await code(fetchLicenceFromDrive(`https://drive.google.com/open?id=${ID}`))).toBe("drive_api_disabled");

    fakeGoogle({ meta: { name: "notes.docx", mimeType: "application/vnd.google-apps.document" } });
    expect(await code(fetchLicenceFromDrive(`https://drive.google.com/open?id=${ID}`))).toBe("wrong_type");

    fakeGoogle({ meta: { name: "big.jpg", mimeType: "image/jpeg", size: String(MAX_BYTES + 1) } });
    expect(await code(fetchLicenceFromDrive(`https://drive.google.com/open?id=${ID}`))).toBe("too_large");
  });

  it("checks the real bytes: a 'jpg' that is really a web page is refused", async () => {
    fakeGoogle({ bytes: HTML });
    expect(await code(fetchLicenceFromDrive(`https://drive.google.com/file/d/${ID}/view`))).toBe("wrong_type");
  });

  it("stops downloading once a file passes 10 MB, even if Drive gave no size", async () => {
    const chunk = new Uint8Array(1024 * 1024);
    chunk.set(JPEG);
    let sent = 0;
    const stream = new ReadableStream({
      pull(c) {
        sent++;
        c.enqueue(chunk);
        if (sent > 20) c.close();
      },
    });
    fakeGoogle({ meta: { name: "x.jpg", mimeType: "image/jpeg" }, dl: new Response(stream, { status: 200 }) });
    expect(await code(fetchLicenceFromDrive(`https://drive.google.com/file/d/${ID}/view`))).toBe("too_large");
    expect(sent).toBeLessThan(15);
  });
});

describe("Drive link and upload give the same result (dummy licence, AI faked)", () => {
  const { readFileSync } = require("node:fs");
  const dummy = new Uint8Array(readFileSync(new URL("../test-fixtures/dummy-licence.jpg", import.meta.url)));
  // What the AI "reads" off the dummy licence (made-up person and number).
  const aiRead = {
    is_driving_licence: true,
    readable: true,
    country: "UK",
    surname: "TESTER",
    first_names: "MS DUMMY SAMPLE",
    date_of_birth: "01.01.1990",
    expiry_date: "31.05.2030",
    licence_number: "TESTE901010DS9AB 12",
  };

  function fakeAll(ai: unknown) {
    process.env.GOOGLE_SERVICE_ACCOUNT_JSON = saJson;
    process.env.GEMINI_API_KEY = "test";
    delete process.env.AZURE_DOCUMENT_INTELLIGENCE_ENDPOINT;
    delete process.env.AZURE_DOCUMENT_INTELLIGENCE_KEY;
    globalThis.fetch = (async (url: string) => {
      const u = String(url);
      if (u === "https://oauth2.googleapis.com/token")
        return new Response(JSON.stringify({ access_token: "ya29.test", expires_in: 3600 }), { status: 200 });
      if (u.includes("alt=media")) return new Response(dummy as BodyInit, { status: 200 });
      if (u.startsWith("https://www.googleapis.com/drive/v3/files/"))
        return new Response(JSON.stringify({ name: "dummy-licence.jpg", mimeType: "image/jpeg", size: String(dummy.length) }), { status: 200 });
      if (u.includes("generativelanguage"))
        return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(ai) }] } }] }), { status: 200 });
      return new Response("unexpected", { status: 500 });
    }) as any;
  }
  afterEach(() => delete process.env.GEMINI_API_KEY);

  it("fills name (no title), expiry and number exactly as an upload would", async () => {
    fakeAll(aiRead);
    const { readLicenceFromDriveLink, toDataUrl } = await import("./drive-licence.server");
    const { readDrivingLicence } = await import("./licence-reader.server");
    const viaDrive = await readLicenceFromDriveLink(`https://drive.google.com/file/d/${ID}/view`);
    const viaUpload = await readDrivingLicence(toDataUrl(dummy, "image/jpeg"));
    expect(viaDrive.ok).toBe(true);
    if (!viaDrive.ok) return;
    expect(viaDrive.read).toEqual(viaUpload);
    expect(viaDrive.read.fullName.value).toBe("Dummy Sample Tester");
    expect(viaDrive.read.expiryDate.value).toBe("2030-05-31");
    expect(viaDrive.read.licenceNumber.value).toBe("TESTE901010DS9AB");
    expect(viaDrive.preview?.startsWith("data:image/jpeg;base64,")).toBe(true);
  });

  it("an unreadable licence is reported as such", async () => {
    fakeAll({ is_driving_licence: true, readable: false });
    const { readLicenceFromDriveLink } = await import("./drive-licence.server");
    const r = await readLicenceFromDriveLink(`https://drive.google.com/open?id=${ID}`);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("unreadable");
  });

  it("logs nothing about the licence or the file", async () => {
    const logged: string[] = [];
    const orig = { log: console.log, info: console.info, warn: console.warn, error: console.error };
    for (const k of ["log", "info", "warn", "error"] as const) (console as any)[k] = (...a: unknown[]) => logged.push(a.map(String).join(" "));
    try {
      const { readLicenceFromDriveLink } = await import("./drive-licence.server");
      fakeAll(aiRead);
      await readLicenceFromDriveLink(`https://drive.google.com/file/d/${ID}/view`);
      fakeAll({ is_driving_licence: true, readable: false });
      await readLicenceFromDriveLink(`https://drive.google.com/file/d/${ID}/view`);
    } finally {
      Object.assign(console, orig);
    }
    const all = logged.join("\n");
    for (const secret of ["TESTER", "Dummy", "TESTE901010", "dummy-licence", ID, "ya29", "PRIVATE KEY"]) expect(all).not.toContain(secret);
  });
});

describe("folder names and the car's plate", () => {
  it("finds a UK plate in the nearest folder name", async () => {
    const { regFromFolders } = await import("./drive-licence.server");
    expect(regFromFolders(["E-CLASS", "BD20 XPU", "Previous Driver"])).toBe("BD20XPU");
    expect(regFromFolders(["Fleet", "bd20xpu - Mercedes"])).toBe("BD20XPU");
    expect(regFromFolders(["LT69GSV", "Car Documents"])).toBe("LT69GSV");
    expect(regFromFolders(["E-CLASS", "Previous Driver"])).toBeNull();
    expect(regFromFolders(["XBD20XPUX"])).toBeNull(); // only a whole plate counts
  });

  it("walks up the folders (skipping Drive's own top labels) and returns the plate", async () => {
    process.env.GOOGLE_SERVICE_ACCOUNT_JSON = saJson;
    const folders: Record<string, { name: string; parents?: string[] }> = {
      f3: { name: "Previous Driver", parents: ["f2"] },
      f2: { name: "BD20 XPU", parents: ["f1"] },
      f1: { name: "E-CLASS", parents: ["f0"] },
      f0: { name: "Computers" },
    };
    globalThis.fetch = (async (url: string) => {
      const u = String(url);
      if (u === "https://oauth2.googleapis.com/token")
        return new Response(JSON.stringify({ access_token: "ya29.test", expires_in: 3600 }), { status: 200 });
      if (u.includes("alt=media")) return new Response(JPEG as BodyInit, { status: 200 });
      const id = u.split("/files/")[1]?.split("?")[0];
      if (id && folders[id]) return new Response(JSON.stringify(folders[id]), { status: 200 });
      if (id === ID)
        return new Response(JSON.stringify({ name: "licence.jpg", mimeType: "image/jpeg", size: "12", parents: ["f3"] }), { status: 200 });
      return new Response("{}", { status: 404 });
    }) as any;
    const f = await fetchLicenceFromDrive(`https://drive.google.com/file/d/${ID}/view`);
    expect(f.folders).toEqual(["E-CLASS", "BD20 XPU", "Previous Driver"]);
    expect(f.vehicleReg).toBe("BD20XPU");
  });

  it("a folder the service account can't see just ends the path; the licence still loads", async () => {
    process.env.GOOGLE_SERVICE_ACCOUNT_JSON = saJson;
    globalThis.fetch = (async (url: string) => {
      const u = String(url);
      if (u === "https://oauth2.googleapis.com/token")
        return new Response(JSON.stringify({ access_token: "ya29.test", expires_in: 3600 }), { status: 200 });
      if (u.includes("alt=media")) return new Response(JPEG as BodyInit, { status: 200 });
      if (u.includes(`/files/${ID}?`))
        return new Response(JSON.stringify({ name: "licence.jpg", mimeType: "image/jpeg", size: "12", parents: ["hidden"] }), { status: 200 });
      return new Response("{}", { status: 404 });
    }) as any;
    const f = await fetchLicenceFromDrive(`https://drive.google.com/file/d/${ID}/view`);
    expect(f.folders).toEqual([]);
    expect(f.vehicleReg).toBeNull();
    expect(f.mimeType).toBe("image/jpeg");
  });
});
