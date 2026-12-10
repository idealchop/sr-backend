/**
 * River Bridge auth checklist ("Checklist each app must pass before prod keys"), exercised with
 * the Bridge's own signer (vendored bridge-kit signRequest) against our mounted
 * bridge-kit verifier.
 */
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import request from "supertest";
import { describe, expect, it } from "vitest";
import {
  AUDIENCE, NOW_MS, OTHER_SA_TOKEN, SECRET_OLD, SECRET_V1, SECRET_V2, WEBHOOK_SECRET,
  WRONG_AUD_TOKEN, buildHarness, requestKeyringJson, seedListedShop, seedProducts,
  orderBody, send, signedHeaders, staticKeyrings, webhookKeyringJson,
} from "./harness";
import {
  assertDistinctDirections, parseRequestKeyring, parseWebhookKeyring, RiverConfigError,
} from "../../../river-bridge/river-keyring";
import { AUTH_LEAK_PATTERN } from "../../../river-bridge/bridge-kit/problems";
import { bridgeSignedPath } from "../../../river-bridge/river-auth";

const SHOP = "shopA";
const KIT_DIR = path.join(__dirname, "../../../river-bridge/bridge-kit");
const UPSTREAM_KIT = "/workspace/rma-bridge-pr/bridge-kit/src";

function setup() {
  const h = buildHarness();
  seedListedShop(h.db, SHOP);
  seedProducts(h.db, SHOP);
  return h;
}

const reasons = (h: ReturnType<typeof buildHarness>) => h.audit.entries.map((e) => e.reasonCode);

describe("vendored bridge-kit", () => {
  it("is byte-identical to River-Mobile-App bridge-kit/src (when the PR checkout exists)", () => {
    let upstream: string[] = [];
    try {
      upstream = readdirSync(UPSTREAM_KIT).filter((f) => f.endsWith(".ts"));
    } catch {
      return; // CI without the sibling checkout: VENDORED.md records the commit.
    }
    for (const f of upstream) {
      expect(readFileSync(path.join(KIT_DIR, f), "utf8")).toBe(
        readFileSync(path.join(UPSTREAM_KIT, f), "utf8"),
      );
    }
  });

  it("signs `/v1/...` like the Bridge registry apiPrefix", () => {
    expect(bridgeSignedPath("/river/v1/shops?lat=1")).toBe("/v1/shops?lat=1");
    expect(bridgeSignedPath("/v1/shops")).toBe("/v1/shops");
  });
});

describe("River Bridge auth checklist", () => {
  it("1. rejects no OIDC token, wrong aud, another service account, garbage (401)", async () => {
    const h = setup();
    for (const token of [null, WRONG_AUD_TOKEN, OTHER_SA_TOKEN, "eyJ.garbage.sig", "not-a-jwt"]) {
      const r = await send(h, { path: `/river/v1/shops/${SHOP}`, token });
      expect(r.status).toBe(401);
    }
    expect(reasons(h)).toEqual([
      "missing_token", "bad_audience", "caller_not_allowed", "oidc_invalid", "oidc_required",
    ]);
  });

  it("2. rejects a valid token with a missing or wrong signature (401)", async () => {
    const h = setup();
    const ok = signedHeaders({ path: `/river/v1/shops/${SHOP}` });
    const noSig = { ...ok.headers } as Record<string, string>;
    delete noSig["X-River-Signature"];
    let r = request(h.app).get(`/river/v1/shops/${SHOP}`);
    for (const [k, v] of Object.entries(noSig)) r = r.set(k, v);
    expect((await r).status).toBe(401);
    expect((await send(h, { path: `/river/v1/shops/${SHOP}`, secret: "x".repeat(40) })).status)
      .toBe(401);
    expect((await send(h, { path: `/river/v1/shops/${SHOP}`, signPath: "/v1/shops" })).status)
      .toBe(401);
    // Signing the un-trimmed mount path is not what the Bridge does -> rejected.
    expect((await send(h, { path: `/river/v1/shops/${SHOP}`, signPath: `/river/v1/shops/${SHOP}` }))
      .status).toBe(401);
    expect(reasons(h)).toEqual(["bad_signature", "bad_signature", "bad_signature", "bad_signature"]);
  });

  it("3. rejects timestamps 6 minutes old or ahead; accepts 4 minutes", async () => {
    const h = setup();
    const t = Math.floor(NOW_MS / 1000);
    expect((await send(h, { path: `/river/v1/shops/${SHOP}`, timestamp: String(t - 360) })).status)
      .toBe(401);
    expect((await send(h, { path: `/river/v1/shops/${SHOP}`, timestamp: String(t + 360) })).status)
      .toBe(401);
    expect((await send(h, { path: `/river/v1/shops/${SHOP}`, timestamp: String(t - 240) })).status)
      .toBe(200);
    expect(reasons(h).slice(0, 2)).toEqual(["timestamp_window", "timestamp_window"]);
  });

  it("4. rejects a reused nonce within 10 minutes and a non-UUIDv4 nonce; TTL stored", async () => {
    const h = setup();
    const nonce = "3f0c9a52-6f7e-4a5e-9a0b-2d1c7e4b8a11";
    expect((await send(h, { path: `/river/v1/shops/${SHOP}`, nonce })).status).toBe(200);
    expect((await send(h, { path: `/river/v1/shops/${SHOP}`, nonce })).status).toBe(401);
    expect((await send(h, { path: `/river/v1/shops/${SHOP}`, nonce: "not-a-uuid" })).status)
      .toBe(401);
    expect(reasons(h).slice(1, 3)).toEqual(["replayed_nonce", "bad_nonce"]);
    const nonceDocs = h.db.docsIn("river_bridge_nonces");
    expect(nonceDocs).toHaveLength(1);
    const d = nonceDocs[0][1];
    expect(d.expireAt.toMillis() - NOW_MS).toBe(10 * 60 * 1000);
    expect(JSON.stringify(d)).not.toContain(nonce); // stored hashed
  });

  it("5. rejects a body changed by one byte after signing (401)", async () => {
    const h = setup();
    const r = await send(h, {
      method: "POST", path: "/river/v1/orders", body: orderBody,
      tamper: (b) => b.replace("\"quantity\":2", "\"quantity\":3"),
    });
    expect(r.status).toBe(401);
    expect(h.createPendingCalls).toHaveLength(0);
  });

  it("6. accepts both active versions during rotation; rejects retired/unknown/crossed", async () => {
    const h = setup();
    const p = `/river/v1/shops/${SHOP}`;
    expect((await send(h, { path: p, keyId: "bridge-to-smart_refill-dev-v1", secret: SECRET_V1 }))
      .status).toBe(200);
    expect((await send(h, { path: p, keyId: "bridge-to-smart_refill-dev-v2", secret: SECRET_V2 }))
      .status).toBe(200);
    expect((await send(h, { path: p, keyId: "bridge-to-smart_refill-dev-v0", secret: SECRET_OLD }))
      .status).toBe(401);
    expect((await send(h, { path: p, keyId: "bridge-to-smart_refill-dev-v9", secret: SECRET_V1 }))
      .status).toBe(401);
    expect((await send(h, { path: p, keyId: "bridge-to-smart_refill-dev-v2", secret: SECRET_V1 }))
      .status).toBe(401);
    expect(h.audit.entries.slice(2).map((e) => e.reasonCode)).toEqual([
      "unknown_key_id", "unknown_key_id", "bad_signature",
    ]);
    expect(() => parseRequestKeyring(requestKeyringJson({
      keys: [1, 2, 3].map((n) => ({
        keyId: `bridge-to-smart_refill-dev-v${n}`, secret: `s${n}`.padEnd(40, "x"),
        status: "active", scopes: [],
      })),
    }), "dev")).toThrow(RiverConfigError);
  });

  it("7. constant-time comparison: kit timingSafeEqual; our code never compares MACs", () => {
    const canonical = readFileSync(path.join(KIT_DIR, "canonical.ts"), "utf8");
    expect(canonical).toContain("timingSafeEqual");
    const auth = readFileSync(path.join(__dirname, "../../../river-bridge/river-auth.ts"), "utf8");
    expect(auth).toContain("verifyRequest(");
    expect(auth).not.toMatch(/createHmac|macHex|signature\s*===|===\s*signature/);
  });

  it("8. request and webhook secrets differ; dev keys fail on prod", () => {
    const sameSecretHook = webhookKeyringJson({
      keys: [{ keyId: "smart_refill-to-bridge-dev-v1", secret: SECRET_V1, status: "active" }],
    });
    expect(() => assertDistinctDirections(
      parseRequestKeyring(requestKeyringJson(), "dev"),
      parseWebhookKeyring(sameSecretHook, "dev"),
    )).toThrow(/must differ/);
    expect(() => assertDistinctDirections(
      parseRequestKeyring(requestKeyringJson(), "dev"),
      parseWebhookKeyring(webhookKeyringJson(), "dev"),
    )).not.toThrow();
    expect(() => parseRequestKeyring(requestKeyringJson(), "prod")).toThrow(/env mismatch/);
    expect(() => parseWebhookKeyring(webhookKeyringJson(), "prod")).toThrow(/env mismatch/);
    // Old naming (no underscore) is rejected: key ids must match the Bridge registry.
    expect(() => parseRequestKeyring(requestKeyringJson({
      keys: [{ keyId: "bridge-to-smartrefill-dev-v1", secret: SECRET_V1, status: "active", scopes: [] }],
    }), "dev")).toThrow(RiverConfigError);
    expect(WEBHOOK_SECRET).not.toBe(SECRET_V1);
  });

  it("8b. a prod instance holding dev keys serves 503, never 200", async () => {
    const h = buildHarness({
      config: { env: "prod" },
      keyrings: {
        getRequestKeyring: async () => parseRequestKeyring(requestKeyringJson(), "prod"),
        getWebhookKeyring: async () => parseWebhookKeyring(webhookKeyringJson(), "prod"),
      },
    });
    seedListedShop(h.db, SHOP);
    const r = await send(h, { path: `/river/v1/shops/${SHOP}` });
    expect(r.status).toBe(503);
    expect(r.body.code).toBe("unavailable");
  });

  it("9. failure bodies are the kit's generic problem+json", async () => {
    const h = setup();
    const t = Math.floor(NOW_MS / 1000);
    const p = `/river/v1/shops/${SHOP}`;
    const failures = await Promise.all([
      send(h, { path: p, token: null }),
      send(h, { path: p, token: OTHER_SA_TOKEN }),
      send(h, { path: p, keyId: "bridge-to-smart_refill-dev-v9" }),
      send(h, { path: p, timestamp: String(t - 999) }),
      send(h, { path: p, secret: "y".repeat(40) }),
      send(h, { path: p, proto: null }),
    ]);
    for (const r of failures) {
      expect(r.status).toBe(401);
      expect(r.headers["content-type"]).toContain("application/problem+json");
      expect(r.body).toEqual({
        type: "https://river.app/problems/unauthorized", title: "Unauthorized",
        status: 401, code: "unauthorized",
      });
      expect(JSON.stringify(r.body)).not.toMatch(AUTH_LEAK_PATTERN);
    }
    const ro = buildHarness({
      keyrings: staticKeyrings(requestKeyringJson({
        keys: [{
          keyId: "bridge-to-smart_refill-dev-v1", secret: SECRET_V1, status: "active",
          scopes: ["shops:read"],
        }],
      })),
    });
    seedListedShop(ro.db, SHOP);
    seedProducts(ro.db, SHOP);
    const forbidden = await send(ro, { method: "POST", path: "/river/v1/orders", body: orderBody });
    expect(forbidden.status).toBe(403);
    expect(forbidden.body).toEqual({
      type: "https://river.app/problems/forbidden", title: "Forbidden", status: 403, code: "forbidden",
    });
    expect(ro.audit.entries.at(-1)?.reasonCode).toBe("missing_scope");
  });

  it("10. Idempotency-Key: missing 400, replay returns stored response, other body 422", async () => {
    const h = setup();
    const missing = await send(h, {
      method: "POST", path: "/river/v1/orders", body: orderBody, idempotencyKey: null,
    });
    expect(missing.status).toBe(400);
    expect(missing.body.code).toBe("invalid_request");
    const tooShort = await send(h, {
      method: "POST", path: "/river/v1/orders", body: orderBody, idempotencyKey: "short",
    });
    expect(tooShort.status).toBe(400);

    const first = await send(h, {
      method: "POST", path: "/river/v1/orders", body: orderBody, idempotencyKey: "order-key-0001",
    });
    expect(first.status).toBe(201);
    await new Promise((r) => setTimeout(r, 10)); // kit stores after res.end
    const replay = await send(h, {
      method: "POST", path: "/river/v1/orders", body: orderBody, idempotencyKey: "order-key-0001",
    });
    expect(replay.status).toBe(201);
    expect(replay.headers["idempotent-replayed"]).toBe("true");
    expect(replay.body).toEqual(first.body);
    expect(h.createPendingCalls).toHaveLength(1);

    const changed = await send(h, {
      method: "POST", path: "/river/v1/orders", idempotencyKey: "order-key-0001",
      body: { ...orderBody, lines: [{ id: "p-round", quantity: 3 }] },
    });
    expect(changed.status).toBe(422);
    expect(changed.body.code).toBe("idempotency_key_reused");
    expect(h.createPendingCalls).toHaveLength(1);
  });

  it("11. every attempt is audited without secrets, tokens, nonces or phone numbers", async () => {
    const h = setup();
    await send(h, { path: `/river/v1/shops/${SHOP}`, token: null });
    await send(h, { path: `/river/v1/shops/${SHOP}` });
    await send(h, { method: "POST", path: "/river/v1/orders", body: orderBody });
    await new Promise((r) => setTimeout(r, 20));
    expect(h.audit.entries).toHaveLength(3);
    for (const e of h.audit.entries) {
      expect(e).toEqual(expect.objectContaining({
        requestId: expect.any(String), direction: "inbound", method: expect.any(String),
        path: expect.stringContaining("/river/v1/"), result: expect.any(String),
        status: expect.any(Number), reasonCode: expect.any(String),
      }));
    }
    expect(h.audit.entries[1]).toEqual(expect.objectContaining({
      result: "allowed", status: 200, keyId: "bridge-to-smart_refill-dev-v1",
      callerEmail: "river-bridge@rivermobile-ph.iam.gserviceaccount.com",
    }));
    expect(h.audit.entries[2].orderId).toMatch(/^sro_/);
    const blob = JSON.stringify(h.audit.entries);
    for (const f of [SECRET_V1, SECRET_V2, "eyJ.valid-oidc.sig", "+639171234567", "9171234567",
      "Bearer"]) {
      expect(blob).not.toContain(f);
    }
  });

  it("12. plain HTTP is refused; config URLs must be HTTPS", async () => {
    const h = setup();
    expect((await send(h, { path: `/river/v1/shops/${SHOP}`, proto: null })).status).toBe(401);
    expect((await send(h, { path: `/river/v1/shops/${SHOP}`, proto: "http" })).status).toBe(401);
    expect(reasons(h)).toEqual(["insecure_transport", "insecure_transport"]);
    expect(() => parseWebhookKeyring(
      webhookKeyringJson({ url: "http://bridge.example.test/hooks/smart_refill" }), "dev",
    )).toThrow(/https/);
    expect(() => parseRequestKeyring(requestKeyringJson({ audience: "http://x.test" }), "dev"))
      .toThrow(/https/);
  });

  it("13. body cap and kill switch", async () => {
    const h = setup();
    const big = { ...orderBody, notes: "x".repeat(17 * 1024) };
    const r = await send(h, { method: "POST", path: "/river/v1/orders", body: big });
    expect(r.status).toBe(413);
    expect(r.body.code).toBe("payload_too_large");
    const off = buildHarness({ config: { enabled: false } });
    expect((await request(off.app).get("/river/v1/health")).status).toBe(404);
    expect((await send(off, { path: `/river/v1/shops/${SHOP}` })).status).toBe(404);
  });

  it("signature covers the sorted query string", async () => {
    const h = setup();
    const r = await send(h, {
      path: "/river/v1/shops?lng=121.0494&lat=14.6507&radiusKm=3",
      signPath: "/v1/shops?lat=14.6507&lng=121.0494&radiusKm=3",
    });
    expect(r.status).toBe(200);
    const tampered = signedHeaders({ path: "/river/v1/shops?lat=14.6507&lng=121.0494&radiusKm=3" });
    let req = request(h.app).get("/river/v1/shops?lat=14.6507&lng=121.0494&radiusKm=20");
    for (const [k, v] of Object.entries(tampered.headers)) req = req.set(k, v);
    expect((await req).status).toBe(401);
  });

  it("health needs no auth and matches openapi Health", async () => {
    const h = setup();
    const r = await request(h.app).get("/river/v1/health");
    expect(r.status).toBe(200);
    expect(r.body).toEqual(expect.objectContaining({
      status: "ok", apiVersion: "v1", app: "smart_refill", env: "dev", database: "riverdb-dev",
    }));
  });

  it("audience is the single registry audience", () => {
    expect(parseRequestKeyring(requestKeyringJson(), "dev").audience).toBe(AUDIENCE);
  });
});
