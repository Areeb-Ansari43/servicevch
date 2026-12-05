import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  cancelPaymentRequest,
  createPaymentRequest,
  decryptSecret,
  encryptSecret,
  followPayment,
  forgetTokens,
  parseSse,
  startPairing,
  teyaConfig,
  waitForPairing,
} from "./teya.server";

const realFetch = globalThis.fetch;
const ENV = ["TEYA_ENV", "TEYA_PARTNER_CLIENT_ID", "TEYA_PARTNER_CLIENT_SECRET", "TEYA_ENCRYPTION_KEY", "TEYA_API_BASE", "TEYA_TOKEN_URL"];
beforeEach(() => {
  process.env.TEYA_PARTNER_CLIENT_ID = "partner-id";
  process.env.TEYA_PARTNER_CLIENT_SECRET = "partner-secret";
  process.env.TEYA_ENCRYPTION_KEY = "test-encryption-key";
  forgetTokens();
});
afterEach(() => {
  globalThis.fetch = realFetch;
  for (const k of ENV) delete process.env[k];
});

const sse = (events: string) =>
  new Response(
    new ReadableStream({
      start(c) {
        // Split into small chunks to prove events spanning chunks are handled.
        const enc = new TextEncoder().encode(events);
        for (let i = 0; i < enc.length; i += 7) c.enqueue(enc.slice(i, i + 7));
        c.close();
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
const token = () => new Response(JSON.stringify({ access_token: "tok", expires_in: 900 }), { status: 200 });
const conn = { storeId: "store-1", terminalId: "term-1", credentials: { clientId: "store-cid", clientSecret: "store-sec", scopes: ["payment_requests", "poslink"] } };

type Call = { url: string; method: string; headers: Headers; body: any };
function fake(route: (c: Call) => Response) {
  const calls: Call[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
    const c = {
      url: String(url),
      method: init.method ?? "GET",
      headers: new Headers(init.headers),
      body:
        typeof init.body === "string"
          ? init.body.startsWith("{")
            ? JSON.parse(init.body)
            : init.body
          : init.body instanceof URLSearchParams
            ? init.body.toString()
            : init.body,
    };
    calls.push(c);
    return route(c);
  }) as any;
  return calls;
}

describe("Teya card machine", () => {
  it("uses Teya's test environment unless told production", () => {
    expect(teyaConfig().apiBase).toBe("https://api.teya.xyz");
    process.env.TEYA_ENV = "production";
    expect(teyaConfig().apiBase).toBe("https://api.teya.com");
    expect(teyaConfig().tokenUrl).toBe("https://id.teya.com/oauth/v2/oauth-token");
  });

  it("reads Server-Sent Events, skipping keepalive comments", () => {
    const { events, rest } = parseSse(":keepalive\n\nevent: diff\ndata: {\"a\":1}\n\nevent: full\ndata: {\"b\"");
    expect(events).toEqual([{ event: "diff", data: '{"a":1}' }]);
    expect(rest).toBe('event: full\ndata: {"b"');
  });

  it("pairing: partner token with epos_pairing scope, then the code, then store credentials", async () => {
    const calls = fake((c) => {
      if (c.url.includes("oauth-token")) return token();
      if (c.url.endsWith("/epos/pairings"))
        return new Response(JSON.stringify({ pairing_id: "p1", user_code: "482913", expires_at: "2030-01-01T00:00:00Z" }), { status: 201 });
      return sse(
        ':keepalive\n\nevent: paired\ndata: {"status":"PAIRED","client_id":"cid","client_secret":"sec","scopes":["payment_requests","poslink"],"store_id":"s1","terminal_id":"T1"}\n\n',
      );
    });
    const p = await startPairing("Front counter", "idem-1");
    expect(p).toEqual({ pairingId: "p1", userCode: "482913", expiresAt: "2030-01-01T00:00:00Z" });
    expect(calls[0].body).toContain("scope=epos_pairing");
    expect(calls[0].headers.get("Authorization")).toBe(`Basic ${btoa("partner-id:partner-secret")}`);
    expect(calls[1].headers.get("Idempotency-Key")).toBe("idem-1");
    expect(calls[1].headers.get("User-Agent")).toMatch(/VCH/);
    const out = await waitForPairing("p1", 2000);
    expect(out).toEqual({ status: "PAIRED", storeId: "s1", terminalId: "T1", credentials: { clientId: "cid", clientSecret: "sec", scopes: ["payment_requests", "poslink"] } });
    expect(calls.at(-1)!.url).toBe("https://api.teya.xyz/poslink/v1/epos/pairings/p1/events");
  });

  it("an expired code is reported", async () => {
    fake((c) => (c.url.includes("oauth-token") ? token() : sse('event: expired\ndata: {"status":"EXPIRED"}\n\n')));
    expect(await waitForPairing("p1", 2000)).toEqual({ status: "EXPIRED" });
  });

  it("sends the amount in pence to the paired machine with an idempotency key", async () => {
    const calls = fake((c) =>
      c.url.includes("oauth-token")
        ? token()
        : new Response(JSON.stringify({ payment_request_id: "pr1", status: "NEW" }), { status: 201 }),
    );
    const snap = await createPaymentRequest(conn, { amountPence: 23050, reference: "VCH-1", idempotencyKey: "k1", eposInstanceId: "crm" });
    expect(snap.payment_request_id).toBe("pr1");
    const post = calls[1];
    expect(post.url).toBe("https://api.teya.xyz/poslink/v3/payment-requests");
    expect(post.headers.get("Idempotency-Key")).toBe("k1");
    expect(post.body).toEqual({
      store_id: "store-1",
      terminal_id: "term-1",
      requested_amount: { amount: 23050, currency: "GBP" },
      transaction_type: "SALE",
      merchant_reference: "VCH-1",
      epos_instance_id: "crm",
    });
    expect(calls[0].body).toContain("scope=payment_requests+poslink");
  });

  it("follows a payment through diffs to a successful final snapshot with card details", async () => {
    fake((c) =>
      c.url.includes("oauth-token")
        ? token()
        : sse(
            'event: full\ndata: {"payment_request_id":"pr1","status":"NEW"}\n\n' +
              'event: diff\ndata: {"payment_request_id":"pr1","status":"IN_PROGRESS","progress_status":"WAITING_FOR_CARD_ENTRY"}\n\n' +
              'event: diff\ndata: {"payment_request_id":"pr1","status":"IN_PROGRESS","progress_status":"PIN_ENTRY"}\n\n' +
              'event: full\ndata: {"payment_request_id":"pr1","status":"SUCCESSFUL","gateway_payment_id":"g1","metadata":{"payment_method_details":{"card":{"last4":"1234","brand":"VISA"},"authorisation_code":"A8RLR8"}}}\n\n',
          ),
    );
    const s = await followPayment(conn, "pr1", 3000);
    expect(s.status).toBe("SUCCESSFUL");
    expect(s.metadata?.payment_method_details?.card?.last4).toBe("1234");
    expect(s.progress_status).toBeUndefined();
  });

  it("stops at the time limit and returns the in-progress state", async () => {
    fake((c) => {
      if (c.url.includes("oauth-token")) return token();
      return new Response(
        new ReadableStream({
          start(ctl) {
            ctl.enqueue(new TextEncoder().encode('event: diff\ndata: {"payment_request_id":"pr1","status":"IN_PROGRESS","progress_status":"CARD_PRESENTED"}\n\n'));
            // never closes
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    });
    const s = await followPayment(conn, "pr1", 300);
    expect(s).toMatchObject({ status: "IN_PROGRESS", progress_status: "CARD_PRESENTED" });
  });

  it("cancel asks for CANCELLING", async () => {
    const calls = fake((c) => (c.url.includes("oauth-token") ? token() : new Response("{}", { status: 200 })));
    await cancelPaymentRequest(conn, "pr1");
    expect(calls[1].method).toBe("PATCH");
    expect(calls[1].url).toBe("https://api.teya.xyz/poslink/v2/payment-requests/pr1");
    expect(calls[1].body).toEqual({ status: "CANCELLING" });
  });

  it("refused credentials are explained, without the secret", async () => {
    fake(() => new Response('{"code":"invalid_client"}', { status: 401 }));
    await expect(startPairing("x", "k")).rejects.toThrow(/refused the CRM's credentials/);
  });

  it("encrypts the store secret so the database never holds it in plain text", async () => {
    const enc = await encryptSecret("store-secret-value");
    expect(enc).not.toContain("store-secret-value");
    expect(await decryptSecret(enc)).toBe("store-secret-value");
    process.env.TEYA_ENCRYPTION_KEY = "different";
    await expect(decryptSecret(enc)).rejects.toThrow(/Pair again/);
  });
});
