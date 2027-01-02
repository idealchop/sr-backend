/** Direct-linked River Partner stations without an address or map pin. */
import { describe, expect, it } from "vitest";
import { buildHarness, orderBody, seedListedShop, seedProducts, send } from "./harness";
import { directShopSummary, listedShopSummary } from "../../../river-bridge/river-shops-service";

const DIRECT = "river-station-direct";

function setupDirect(over: Record<string, unknown> = {}) {
  const h = buildHarness();
  seedListedShop(h.db, "shopA");
  h.db.put(`businesses/${DIRECT}`, {
    businessName: "GSIS Water Station",
    name: "GSIS Water Station",
    onboardingComplete: true,
    riverMobile: { listed: true, directOnly: true },
    ...over,
  });
  seedProducts(h.db, DIRECT);
  return h;
}

describe("addressless direct-linked stations", () => {
  it("GET /shops/{id} works for a listed station with no address or pin", async () => {
    const h = setupDirect();
    const r = await send(h, { path: `/river/v1/shops/${DIRECT}` });
    expect(r.status).toBe(200);
    expect(r.body.shop.id).toBe(DIRECT);
    expect(r.body.shop.name).toBe("GSIS Water Station");
    expect(r.body.shop.address).toBe("");
    expect(r.body.shop.location).toBeUndefined();
  });

  it("GET /shops/{id}/catalog and availability work for a pinless listed station", async () => {
    const h = setupDirect();
    const c = await send(h, { path: `/river/v1/shops/${DIRECT}/catalog` });
    expect(c.status).toBe(200);
    expect(c.body.items.map((i: { id: string }) => i.id)).toContain("p-round");
    const a = await send(h, { path: `/river/v1/shops/${DIRECT}/availability?date=2026-11-24` });
    expect(a.status).toBe(200);
    expect(a.body.inStock).toBe(true);
  });

  it("POST /orders succeeds for a pinless listed station, and status can be read", async () => {
    const h = setupDirect();
    const r = await send(h, {
      method: "POST", path: "/river/v1/orders", body: { ...orderBody, shopId: DIRECT },
    });
    expect(r.status).toBe(201);
    expect(h.createPendingCalls).toHaveLength(1);
    expect(h.createPendingCalls[0].shopId).toBe(DIRECT);
    const s = await send(h, { path: `/river/v1/orders/${r.body.orderId}` });
    expect(s.status).toBe(200);
    expect(s.body.status).toBe("requested");
  });

  it("near-me search excludes the pinless station even with a wide radius", async () => {
    const h = setupDirect();
    const r = await send(h, { path: "/river/v1/shops?lat=14.6507&lng=121.0494&radiusKm=200" });
    expect(r.status).toBe(200);
    const ids = r.body.shops.map((s: { id: string }) => s.id);
    expect(ids).toContain("shopA");
    expect(ids).not.toContain(DIRECT);
  });

  it("near-me search still excludes a listed station that has an address but no pin", async () => {
    const h = setupDirect({ location: { address: "Somewhere" } });
    const r = await send(h, { path: "/river/v1/shops?lat=14.6507&lng=121.0494&radiusKm=200" });
    expect(r.body.shops.map((s: { id: string }) => s.id)).not.toContain(DIRECT);
    expect((await send(h, { path: `/river/v1/shops/${DIRECT}` })).status).toBe(200);
  });

  it("a pinless station that is not explicitly listed stays 404 by id", async () => {
    for (const riverMobile of [undefined, { listed: false }]) {
      const h = setupDirect({ riverMobile });
      expect((await send(h, { path: `/river/v1/shops/${DIRECT}` })).status).toBe(404);
      expect((await send(h, { path: `/river/v1/shops/${DIRECT}/catalog` })).status).toBe(404);
      const o = await send(h, {
        method: "POST", path: "/river/v1/orders", body: { ...orderBody, shopId: DIRECT },
      });
      expect(o.status).toBe(404);
    }
  });

  it("a pinless listed station that is deactivated or deleted stays 404", async () => {
    for (const over of [{ inactivityDeactivatedAt: "2026-09-20" }, { deleted: true }]) {
      const h = setupDirect(over);
      expect((await send(h, { path: `/river/v1/shops/${DIRECT}` })).status).toBe(404);
    }
  });

  it("normal listed stations keep their address and location", async () => {
    const h = setupDirect();
    const r = await send(h, { path: "/river/v1/shops/shopA" });
    expect(r.status).toBe(200);
    expect(r.body.shop.location).toEqual({
      lat: 14.6507, lng: 121.0494, formattedAddress: "shopA Street, Quezon City",
    });
    expect(directShopSummary("x", undefined)).toBeNull();
    expect(listedShopSummary(DIRECT, { riverMobile: { listed: true } })).toBeNull();
  });
});
