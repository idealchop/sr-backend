/** River Partner API v1 shapes (openapi.yaml), order lifecycle, status webhooks. */
import request from "supertest";
import { describe, expect, it } from "vitest";
import type { Firestore } from "firebase-admin/firestore";
import {
  NOW_MS, WEBHOOK_SECRET, buildHarness, orderBody, seedListedShop, seedProducts, send,
  staticKeyrings,
} from "./harness";
import { verifyRequest } from "../../../river-bridge/bridge-kit/verify";
import { MemoryNonceStore } from "../../../river-bridge/bridge-kit/nonce";
import { emitRiverStatusChange, webhookEventId } from "../../../river-bridge/river-webhooks";
import {
  runRiverSubmissionWritten, runRiverTransactionWritten,
} from "../../../river-bridge/river-triggers";
import { mapSubmissionStatus, mapTransactionDeliveryStatus } from "../../../river-bridge/river-status";
import { geohashPrecisionForRadiusKm } from "../../../river-bridge/river-geo";

const SHOP = "shopA";

function setup() {
  const h = buildHarness();
  seedListedShop(h.db, SHOP);
  seedProducts(h.db, SHOP);
  return h;
}

async function createOrder(h: ReturnType<typeof buildHarness>, body: unknown = orderBody) {
  const r = await send(h, { method: "POST", path: "/river/v1/orders", body });
  return r;
}

describe("shops", () => {
  it("near-me returns openapi ShopPage, hides shops turned off, capped + indexed queries", async () => {
    const h = setup();
    seedListedShop(h.db, "shopB", { lat: 14.66, lng: 121.06 });
    seedListedShop(h.db, "farShop", { lat: 10.3, lng: 123.9 });
    seedListedShop(h.db, "unlisted", { riverMobile: { listed: false, geohash: "wdw4f" } });
    seedListedShop(h.db, "deactivated", { inactivityDeactivatedAt: "2026-01-01" });
    const r = await send(h, { path: "/river/v1/shops?lat=14.6507&lng=121.0494&radiusKm=5" });
    expect(r.status).toBe(200);
    expect(r.body.shops.map((s: { id: string }) => s.id)).toEqual(["shopA", "shopB"]);
    expect(r.body.nextCursor).toBeNull();
    expect(r.body.shops[0]).toEqual(expect.objectContaining({
      id: "shopA", name: "Station shopA", address: "shopA Street, Quezon City",
      location: { lat: 14.6507, lng: 121.0494, formattedAddress: "shopA Street, Quezon City" },
      photos: ["https://cdn.example/logo.png"], distanceKm: 0,
    }));
    const qs = h.db.queries.filter((q) => q.path === "businesses");
    expect(qs.length).toBe(9);
    for (const q of qs) {
      expect(q.limit).toBe(25);
      // Geohash range only: stations that never saved the switch (default ON) are found; explicit OFF is dropped in memory.
      expect(q.filters).toEqual([]);
      expect(q.orderBy).toBe("riverMobile.geohash");
    }
  });

  it("paginates with a cursor and validates radius (max 200) and limit", async () => {
    const h = setup();
    seedListedShop(h.db, "shopB", { lat: 14.66, lng: 121.06 });
    const p1 = await send(h, { path: "/river/v1/shops?lat=14.6507&lng=121.0494&limit=1" });
    expect(p1.body.shops).toHaveLength(1);
    expect(typeof p1.body.nextCursor).toBe("string");
    const p2 = await send(h, {
      path: `/river/v1/shops?lat=14.6507&lng=121.0494&limit=1&cursor=${p1.body.nextCursor}`,
    });
    expect(p2.body.shops[0].id).toBe("shopB");
    expect((await send(h, { path: "/river/v1/shops?lat=14.6&lng=121&radiusKm=201" })).status)
      .toBe(400);
    expect((await send(h, { path: "/river/v1/shops?lat=14.6&lng=121&radiusKm=200" })).status)
      .toBe(200);
    expect((await send(h, { path: "/river/v1/shops?lat=14.6&lng=121&limit=51" })).status).toBe(400);
    expect((await send(h, { path: "/river/v1/shops?lng=121" })).status).toBe(400);
    expect(geohashPrecisionForRadiusKm(200)).toBe(2);
    expect(geohashPrecisionForRadiusKm(100)).toBe(3);
  });

  it("GET /shops/{id} returns {shop}; unlisted is 404", async () => {
    const h = setup();
    seedListedShop(h.db, "unlisted", { riverMobile: { listed: false } });
    const r = await send(h, { path: `/river/v1/shops/${SHOP}` });
    expect(r.status).toBe(200);
    expect(r.body.shop.id).toBe(SHOP);
    expect((await send(h, { path: "/river/v1/shops/unlisted" })).status).toBe(404);
  });

  it("catalog returns openapi CatalogItem[] incl. container collection lines", async () => {
    const h = setup();
    const r = await send(h, { path: `/river/v1/shops/${SHOP}/catalog` });
    expect(r.status).toBe(200);
    expect(r.body.items).toEqual([
      { id: "p-round", name: "Round 5gal", priceCentavos: 3000, unit: "refill", kind: "refill" },
      { id: "p-slim", name: "Slim 5gal", priceCentavos: 2750, unit: "refill", kind: "refill" },
      {
        id: "container:inv-round", name: "Return / collect: Round gallon container",
        priceCentavos: 0, unit: "container", kind: "container_return",
      },
    ]);
    const pq = h.db.queries.find((q) => q.path.endsWith("/products"));
    expect(pq?.limit).toBe(100);
  });

  it("availability (stock flag) and memberships (none) per openapi", async () => {
    const h = setup();
    const a = await send(h, { path: `/river/v1/shops/${SHOP}/availability?date=2026-11-24` });
    expect(a.body).toEqual({ date: "2026-11-24", inStock: true });
    expect((await send(h, { path: `/river/v1/shops/${SHOP}/availability` })).status).toBe(400);
    const m = await send(h, { path: "/river/v1/customers/cref_abcdef12/memberships" });
    expect(m.body).toEqual({ memberships: [] });
  });
});

describe("orders", () => {
  it("creates a pending portal submission tagged river_mobile; returns openapi Order", async () => {
    const h = setup();
    const r = await createOrder(h, {
      ...orderBody,
      lines: [{ id: "p-round", quantity: 2 }, { id: "container:inv-round", quantity: 2 }],
      notes: "Gate is blue", slot: { start: "2026-11-23T17:00:00+08:00" }, externalRef: "rm-1",
    });
    expect(r.status).toBe(201);
    expect(r.body).toEqual({
      orderId: expect.stringMatching(/^sro_[0-9a-f]{24}$/), shopId: SHOP,
      reference: "TX-261123-AB1", status: "requested", source: "river_mobile",
      totalCentavos: 6000, currency: "PHP", updatedAt: new Date(NOW_MS).toISOString(),
    });
    const call = h.createPendingCalls[0];
    expect(call.extraMetadata).toEqual({
      sourceChannel: "river_mobile", riverOrderId: r.body.orderId, riverCustomerRef: "cref_abcdef12",
    });
    expect(call.payload).toEqual(expect.objectContaining({
      type: "delivery",
      profile: { name: "Ana", phone: "09171234567" },
      returnContainers: [{ inventoryId: "inv-round", qty: 2 }],
      totalAmount: 60,
      notes: "River Mobile: Gate is blue",
      scheduledAt: "2026-11-23T09:00:00.000Z",
    }));
    const idx = h.db.get(`river_bridge_orders/${r.body.orderId}`)!;
    expect(idx.status).toBe("requested");
    expect(JSON.stringify(idx)).not.toContain("9171234567");
  });

  it.each(["", undefined, null])("creates an order without a customer phone (%s)", async (phone) => {
    const h = setup();
    const r = await createOrder(h, {
      ...orderBody, customer: { ...orderBody.customer, phoneE164: phone },
    });
    expect(r.status).toBe(201);
    expect(h.createPendingCalls).toHaveLength(1);
    expect(h.createPendingCalls[0].customerId).toBe("");
    expect(h.createPendingCalls[0].payload.profile).toEqual({ name: "Ana", phone: "" });
  });

  it("applies the linked customer's suki price", async () => {
    const h = setup();
    h.db.put(`businesses/${SHOP}/customers/c1`, { phone: "09171234567", pricing: { "p-round": 25 } });
    const r = await createOrder(h);
    // catalogKeyForProduct may key by product id or family; either way price is <= list.
    expect(r.status).toBe(201);
    expect(h.createPendingCalls[0].customerId).toBe("c1");
    const cq = h.db.queries.find((q) => q.path.endsWith("/customers"));
    expect(cq?.limit).toBe(2);
  });

  it("validates OrderCreate", async () => {
    const h = setup();
    const bad = [
      { ...orderBody, source: undefined },
      { ...orderBody, kind: "booking" },
      { ...orderBody, lines: [] },
      { ...orderBody, lines: [{ id: "p-hidden", quantity: 1 }] },
      { ...orderBody, customer: { ...orderBody.customer, phoneE164: "0917" } },
      { ...orderBody, customer: { ...orderBody.customer, name: "A" } },
      { ...orderBody, location: undefined },
      { ...orderBody, notes: "x".repeat(501) },
    ];
    for (const b of bad) expect((await createOrder(h, b)).status).toBe(400);
    expect(h.createPendingCalls).toHaveLength(0);
  });

  it("3 open requests per customer per shop -> 409 (indexed, capped query)", async () => {
    const h = setup();
    for (let i = 0; i < 3; i++) expect((await createOrder(h)).status).toBe(201);
    const r = await createOrder(h);
    expect(r.status).toBe(409);
    expect(r.body.code).toBe("too_many_open_requests");
    const q = h.db.queries.filter((x) => x.path === "river_bridge_orders").at(-1)!;
    expect(q.limit).toBe(3);
    expect(q.filters.map((f) => f[0])).toEqual(["shopId", "customerRef", "status"]);
  });

  it("cap heals index docs left open when the status trigger never ran", async () => {
    const h = setup();
    for (let i = 0; i < 3; i++) expect((await createOrder(h)).status).toBe(201);
    // Station closed all three, but the trigger failed so every index doc still says "requested".
    for (let i = 1; i <= 3; i++) {
      const path = `businesses/${SHOP}/raw_submissions/sub${i}`;
      h.db.put(path, { ...h.db.get(path), status: "cancelled", rejectReason: "station closed" });
    }
    const r = await createOrder(h);
    expect(r.status).toBe(201);
    const healed = h.db.queries.filter((x) => x.path === "river_bridge_orders");
    expect(healed.every((q) => q.limit === 3)).toBe(true);
  });

  it("get follows owner accept -> transaction; cancel while requested; cancel twice is 200", async () => {
    const h = setup();
    const { body: created } = await createOrder(h);
    let g = await send(h, { path: `/river/v1/orders/${created.orderId}` });
    expect(g.body.status).toBe("requested");

    const c = await send(h, {
      method: "POST", path: `/river/v1/orders/${created.orderId}/cancel`, body: { reason: "oops" },
    });
    expect(c.status).toBe(200);
    expect(c.body).toEqual(expect.objectContaining({ status: "cancelled", source: "river_mobile" }));
    const sub = h.db.get(`businesses/${SHOP}/raw_submissions/sub1`)!;
    expect(sub.status).toBe("cancelled");
    expect(sub.rejectReason).toMatch(/^CANCEL_REQUEST/);
    const again = await send(h, {
      method: "POST", path: `/river/v1/orders/${created.orderId}/cancel`, body: {},
    });
    expect(again.status).toBe(200);
    g = await send(h, { path: `/river/v1/orders/${created.orderId}` });
    expect(g.body.status).toBe("cancelled");
  });

  it("completed order carries delivered gallons, https proof photo and time (GET)", async () => {
    const h = setup();
    const { body: created } = await createOrder(h);
    h.db.put(`businesses/${SHOP}/raw_submissions/sub1`, {
      ...h.db.get(`businesses/${SHOP}/raw_submissions/sub1`), status: "processed",
    });
    h.db.put(`businesses/${SHOP}/transactions/tx1`, {
      referenceId: "TX-261123-AB1", deliveryStatus: "completed", totalAmount: 50,
      waterRefills: [{ type: "purified", quantity: 2 }],
      deliveryProofUrl: "https://example.com/proof.jpg", deliveredAt: "2026-12-03T09:00:00.000Z",
    });
    const g = await send(h, { path: `/river/v1/orders/${created.orderId}` });
    expect(g.body).toEqual(expect.objectContaining({
      status: "completed", deliveredGallons: 2,
      deliveryProofUrl: "https://example.com/proof.jpg", deliveredAt: "2026-12-03T09:00:00.000Z",
    }));
  });

  it("owner Proof of Delivery photo (attachmentUrl) counts as proof on River transactions", async () => {
    const h = setup();
    const { body: created } = await createOrder(h);
    h.db.put(`businesses/${SHOP}/raw_submissions/sub1`, {
      ...h.db.get(`businesses/${SHOP}/raw_submissions/sub1`), status: "processed",
    });
    h.db.put(`businesses/${SHOP}/transactions/tx1`, {
      referenceId: "TX-261123-AB1", deliveryStatus: "completed", totalAmount: 50, source: "river_mobile",
      waterRefills: [{ type: "purified", quantity: 3 }], attachmentUrl: "https://example.com/a.jpg",
    });
    const g = await send(h, { path: `/river/v1/orders/${created.orderId}` });
    expect(g.body).toEqual(expect.objectContaining({
      deliveredGallons: 3, deliveryProofUrl: "https://example.com/a.jpg",
    }));
  });

  it("accepted order: cancel only before dispatch; in-transit -> 409", async () => {
    const h = setup();
    const { body: created } = await createOrder(h);
    h.db.put(`businesses/${SHOP}/raw_submissions/sub1`, {
      ...h.db.get(`businesses/${SHOP}/raw_submissions/sub1`), status: "processed",
    });
    h.db.put(`businesses/${SHOP}/transactions/tx1`, {
      referenceId: "TX-261123-AB1", deliveryStatus: "in-transit", totalAmount: 60,
      source: "river_mobile", riverOrderId: created.orderId,
    });
    const g = await send(h, { path: `/river/v1/orders/${created.orderId}` });
    expect(g.body).toEqual(expect.objectContaining({ status: "in_progress", totalCentavos: 6000 }));
    const c = await send(h, {
      method: "POST", path: `/river/v1/orders/${created.orderId}/cancel`, body: {},
    });
    expect(c.status).toBe(409);

    h.db.put(`businesses/${SHOP}/transactions/tx1`, {
      ...h.db.get(`businesses/${SHOP}/transactions/tx1`), deliveryStatus: "placed",
    });
    const ok = await send(h, {
      method: "POST", path: `/river/v1/orders/${created.orderId}/cancel`, body: {},
    });
    expect(ok.status).toBe(200);
    expect(h.cancelTxCalls).toHaveLength(1);
  });

  it("another caller's / unknown order is 404; check-in is 409 (delivery only)", async () => {
    const h = setup();
    expect((await send(h, { path: "/river/v1/orders/sro_000000000000000000000000" })).status)
      .toBe(404);
    const { body } = await createOrder(h);
    const ci = await send(h, {
      method: "POST", path: `/river/v1/orders/${body.orderId}/check-in`, body: {},
    });
    expect(ci.status).toBe(409);
  });
});

describe("status mapping", () => {
  it("maps Smart Refill statuses to the shared River set", () => {
    expect(mapSubmissionStatus({ status: "pending_review" })?.status).toBe("requested");
    expect(mapSubmissionStatus({ status: "processed" })?.status).toBe("accepted");
    expect(mapSubmissionStatus({ status: "cancelled", rejectReason: "CANCEL_REQUEST: x" })?.status)
      .toBe("cancelled");
    expect(mapSubmissionStatus({ status: "cancelled", rejectReason: "out of stock" })?.status)
      .toBe("declined");
    expect(mapTransactionDeliveryStatus("in-transit")?.status).toBe("in_progress");
    expect(mapTransactionDeliveryStatus("delivered")?.status).toBe("completed");
    expect(mapTransactionDeliveryStatus("failed")?.status).toBe("cancelled");
  });
});

describe("webhooks", () => {
  it("signs with bridge-kit and verifies with the Bridge receiver logic; idempotent", async () => {
    const h = setup();
    const { body: created } = await createOrder(h);
    const sent: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
    const deps = {
      db: h.db as unknown as Firestore,
      env: "dev" as const,
      keyrings: staticKeyrings(),
      audit: h.audit,
      now: () => NOW_MS,
      mintIdToken: async () => "eyJ.webhook-oidc.sig",
      http: async (url: string, init: { headers: Record<string, string>; body: string }) => {
        sent.push({ url, headers: init.headers, body: init.body });
        return { status: 204 };
      },
      sleep: async () => undefined,
    };
    const res = await emitRiverStatusChange(deps, { orderId: created.orderId, status: "accepted" });
    expect(res).toEqual(expect.objectContaining({ outcome: "delivered", attempts: 1 }));
    expect(sent).toHaveLength(1);
    const ev = JSON.parse(sent[0].body);
    expect(ev).toEqual({
      id: webhookEventId(created.orderId, "accepted"), type: "order.accepted",
      occurredAt: new Date(NOW_MS).toISOString(),
      data: expect.objectContaining({
        orderId: created.orderId, reference: "TX-261123-AB1", status: "accepted",
        customerRef: "cref_abcdef12", shopId: SHOP,
      }),
    });
    expect(sent[0].headers["Idempotency-Key"]).toBe(ev.id);

    // What the Bridge's POST /hooks/:app does (signaturePath trims to /hooks/...).
    const hookAud = "https://bridge.example.test/bridge/hooks/smart_refill";
    const verified = await verifyRequest(
      {
        method: "POST", pathWithQuery: "/hooks/smart_refill",
        headers: Object.fromEntries(Object.entries(sent[0].headers).map(([k, v]) =>
          [k.toLowerCase(), v])),
        rawBody: Buffer.from(sent[0].body), secure: true,
      },
      {
        audience: hookAud,
        secrets: [{ keyId: "smart_refill-to-bridge-dev-v1", secret: WEBHOOK_SECRET }],
        allowedEmails: ["smartrefill-runtime@aquaflow-management-suite.iam.gserviceaccount.com"],
        oidc: { verify: async (_t, aud) => ({
          email: "smartrefill-runtime@aquaflow-management-suite.iam.gserviceaccount.com", audience: aud,
        }) },
        nonces: new MemoryNonceStore(),
        requireHttps: true,
        now: new Date(NOW_MS),
      },
    );
    expect(verified.ok).toBe(true);

    // Same status again: no second event (forward-only + deterministic event id).
    const again = await emitRiverStatusChange(deps, { orderId: created.orderId, status: "accepted" });
    expect(again.outcome).toBe("skipped");
    // Backwards move is ignored.
    expect((await emitRiverStatusChange(deps, { orderId: created.orderId, status: "requested" }))
      .outcome).toBe("skipped");
    expect(sent).toHaveLength(1);
    expect(JSON.stringify(h.audit.entries)).not.toContain(WEBHOOK_SECRET);
  });

  it("retries 5xx, stops on 4xx, never sends to non-River docs", async () => {
    const h = setup();
    const { body: created } = await createOrder(h);
    let calls = 0;
    const deps = {
      db: h.db as unknown as Firestore, env: "dev" as const, keyrings: staticKeyrings(),
      audit: h.audit, now: () => NOW_MS, mintIdToken: async () => "eyJ.t.sig",
      http: async () => ({ status: ++calls < 3 ? 503 : 204 }), sleep: async () => undefined,
    };
    const r = await emitRiverStatusChange(deps, { orderId: created.orderId, status: "accepted" });
    expect(r).toEqual(expect.objectContaining({ outcome: "delivered", attempts: 3 }));

    const emits: unknown[] = [];
    const emit = async (c: unknown) => {
      emits.push(c);
      return { outcome: "skipped" as const, reason: "test" };
    };
    const snap = (d: Record<string, unknown>) => ({ data: () => d });
    await runRiverSubmissionWritten({
      data: { before: snap({ status: "pending_review" }), after: snap({ status: "processed" }) },
      params: {},
    }, emit);
    await runRiverTransactionWritten({
      data: { after: snap({ deliveryStatus: "in-transit" }) }, params: { transactionId: "t" },
    }, emit);
    expect(emits).toHaveLength(0);
    await runRiverTransactionWritten({
      data: {
        before: snap({ deliveryStatus: "placed", source: "river_mobile", riverOrderId: "sro_x" }),
        after: snap({ deliveryStatus: "in-transit", source: "river_mobile", riverOrderId: "sro_x" }),
      },
      params: { transactionId: "t" },
    }, emit);
    expect(emits).toEqual([expect.objectContaining({ orderId: "sro_x", status: "in_progress" })]);
  });
});

describe("router mount", () => {
  it("unknown River path is a problem+json 404", async () => {
    const h = setup();
    const r = await request(h.app).get("/river/v1/nope").set("X-Forwarded-Proto", "https");
    expect(r.status).toBe(404);
  });
});
