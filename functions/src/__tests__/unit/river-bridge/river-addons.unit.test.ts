import { describe, expect, it } from "vitest";
import { buildHarness, orderBody, seedListedShop, seedProducts, send } from "./harness";
import { priceRiverAddOns } from "../../../river-bridge/river-addons";

const SHOP = "shopA";
function setup() {
  const h = buildHarness();
  seedListedShop(h.db, SHOP);
  seedProducts(h.db, SHOP);
  return h;
}
const createOrder = (h: ReturnType<typeof buildHarness>, body: unknown) =>
  send(h, { method: "POST", path: "/river/v1/orders", body });

describe("River Water Refill add-ons", () => {
  it("accepts canonical add-on lines with water and prices them on the server", async () => {
    const h = setup();
    const r = await createOrder(h, {
      ...orderBody,
      lines: [
        { id: "p-round", quantity: 2 },
        { id: "river-addon-dispenser-table", quantity: 1 },
        { id: "river-addon-gallon-slim", quantity: 2 },
        { id: "river-addon-cleaning-deep-clean", quantity: 1 },
      ],
    });
    expect(r.status).toBe(201);
    // 2 x 30 water + 3,000 dispenser + 2 x 250 new gallons + 650 cleaning
    expect(r.body.totalCentavos).toBe(6000 + 300000 + 50000 + 65000);
    const payload = h.createPendingCalls[0].payload;
    expect(payload.refillItems.map((l: { productId: string }) => l.productId)).toEqual(["p-round"]);
    expect(payload.riverAddOns).toEqual([
      { id: "river-addon-dispenser-table", name: "Table-Top Dispenser", qty: 1, unitPrice: 3000 },
      { id: "river-addon-gallon-slim", name: "5-Gallon Slim Container", qty: 2, unitPrice: 250 },
      { id: "river-addon-cleaning-deep-clean", name: "Dispenser Deep Cleaning", qty: 1, unitPrice: 650 },
    ]);
    expect(payload.totalAmount).toBe(4210);
    expect(payload.collectionOnly).toBeUndefined();
    const idx = h.db.get(`river_bridge_orders/${r.body.orderId}`)!;
    expect(idx.lines.filter((l: { addOn?: boolean }) => l.addOn)).toHaveLength(3);
  });

  it("accepts an add-on-only order", async () => {
    const h = setup();
    const r = await createOrder(h, { ...orderBody, lines: [{ id: "river-addon-dispenser-floor", quantity: 1 }] });
    expect(r.status).toBe(201);
    expect(r.body.totalCentavos).toBe(300000);
    expect(h.createPendingCalls[0].payload.collectionOnly).toBeUndefined();
  });

  it("uses the station's own catalog price for a listed add-on and ignores client prices", async () => {
    const h = setup();
    h.db.put(`businesses/${SHOP}/products/disp`, { name: "Hot & Cold Floor Dispenser", unitPrice: 2800, active: true });
    const r = await createOrder(h, { ...orderBody, lines: [{ id: "river-addon-dispenser-floor", quantity: 1, unitPriceCentavos: 1 }] });
    expect(r.status).toBe(201);
    expect(r.body.totalCentavos).toBe(280000);
  });

  it("makes the first cleaning visit Included (0) only when the Bridge verified eligibility", async () => {
    const h = setup();
    const yes = await createOrder(h, { ...orderBody, lines: [{ id: "river-addon-cleaning-included", quantity: 3 }], riverSanitaryIncluded: true });
    expect(yes.status).toBe(201);
    expect(yes.body.totalCentavos).toBe(130000);
    expect(h.createPendingCalls[0].payload.riverAddOns).toEqual([
      { id: "river-addon-cleaning-included", name: "Dispenser Deep Cleaning", qty: 1, unitPrice: 0 },
      { id: "river-addon-cleaning-deep-clean", name: "Dispenser Deep Cleaning", qty: 2, unitPrice: 650 },
    ]);
    const no = await createOrder(h, { ...orderBody, lines: [{ id: "river-addon-cleaning-included", quantity: 1 }] });
    expect(no.status).toBe(201);
    expect(no.body.totalCentavos).toBe(65000);
  });

  it("rejects unknown river-addon ids", async () => {
    const h = setup();
    const r = await createOrder(h, { ...orderBody, lines: [{ id: "river-addon-free-water", quantity: 1 }] });
    expect(r.status).toBe(400);
  });

  it("prices included cleaning", () => {
    expect(priceRiverAddOns([{ id: "river-addon-cleaning-included", qty: 1 }], [], true)[0].unitPriceCentavos).toBe(0);
  });
});
