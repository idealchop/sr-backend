/** POST /river/v1/orders/{id}/payment: online (PayMongo) payments reported by the Bridge. */
import { describe, expect, it } from "vitest";
import { buildHarness, orderBody, seedListedShop, seedProducts, send } from "./harness";

const SHOP = "shopA";

function setup() {
  const h = buildHarness();
  seedListedShop(h.db, SHOP);
  seedProducts(h.db, SHOP);
  return h;
}

async function place(h: ReturnType<typeof buildHarness>) {
  return (await send(h, { method: "POST", path: "/river/v1/orders", body: orderBody })).body;
}

const pay = (orderId: string, over: Record<string, unknown> = {}, key?: string) => ({
  method: "POST", path: `/river/v1/orders/${orderId}/payment`, idempotencyKey: key,
  body: { status: "paid", method: "gcash", amountCentavos: 6000, reference: "pay_abc123", ...over },
});

describe("order payment", () => {
  it("pending order: payment rides the submission, so acceptance creates a paid transaction", async () => {
    const h = setup();
    const order = await place(h);
    const r = await send(h, pay(order.orderId));
    expect(r.status).toBe(200);
    expect(r.body).toEqual({
      orderId: order.orderId, duplicate: false,
      payment: { status: "paid", method: "gcash", amountCentavos: 6000, reference: "pay_abc123", applied: "submission" },
    });
    const sub = h.db.get(`businesses/${SHOP}/raw_submissions/sub1`)!;
    expect(sub.payload.payment).toEqual(expect.objectContaining({
      amountPaid: 60, method: "digital_wallet", reference: "pay_abc123",
    }));
    expect(sub.payload.type).toBe("delivery");
    const index = h.db.get(`river_bridge_orders/${order.orderId}`)!;
    expect(index.payment.applied).toBe("submission");
    expect(h.paymentCalls).toHaveLength(0);
  });

  it("accepted order: appends one ledger row, then repeats are no-ops", async () => {
    const h = setup();
    const order = await place(h);
    h.db.put(`businesses/${SHOP}/raw_submissions/sub1`, {
      ...h.db.get(`businesses/${SHOP}/raw_submissions/sub1`), status: "processed",
    });
    h.db.put(`businesses/${SHOP}/transactions/tx1`, {
      referenceId: "TX-261123-AB1", deliveryStatus: "placed", totalAmount: 60, amountPaid: 0,
      source: "river_mobile", riverOrderId: order.orderId,
    });
    const first = await send(h, pay(order.orderId, { method: "card" }));
    expect(first.status).toBe(200);
    expect(first.body.payment.applied).toBe("transaction");
    expect(h.paymentCalls).toHaveLength(1);
    expect(h.paymentCalls[0]).toEqual(expect.objectContaining({
      shopId: SHOP, txId: "tx1", paymentId: "pay-river-pay_abc123", amountPesos: 60, method: "other",
    }));
    const tx = h.db.get(`businesses/${SHOP}/transactions/tx1`)!;
    expect(tx.paymentStatus).toBe("paid");
    expect(tx.amountPaid).toBe(60);

    const again = await send(h, pay(order.orderId, { method: "card" }));
    expect(again.status).toBe(200);
    expect(again.body.duplicate).toBe(true);
    expect(h.paymentCalls).toHaveLength(1);
    expect(h.db.get(`businesses/${SHOP}/transactions/tx1`)!.payments).toHaveLength(1);
  });

  it("a different payment on a paid order is 409; the amount never exceeds the order total", async () => {
    const h = setup();
    const order = await place(h);
    const big = await send(h, pay(order.orderId, { amountCentavos: 999900 }));
    expect(big.status).toBe(200);
    expect(h.db.get(`businesses/${SHOP}/raw_submissions/sub1`)!.payload.payment.amountPaid).toBe(60);
    const other = await send(h, pay(order.orderId, { reference: "pay_other999" }));
    expect(other.status).toBe(409);
    expect(other.body.code).toBe("already_paid");
  });

  it("processed but transaction not readable yet: 503 so the Bridge retries; then it lands", async () => {
    const h = setup();
    const order = await place(h);
    h.db.put(`businesses/${SHOP}/raw_submissions/sub1`, {
      ...h.db.get(`businesses/${SHOP}/raw_submissions/sub1`), status: "processed",
    });
    const early = await send(h, pay(order.orderId));
    expect(early.status).toBe(503);
    expect(h.db.get(`river_bridge_orders/${order.orderId}`)!.payment).toBeUndefined();
    h.db.put(`businesses/${SHOP}/transactions/tx1`, {
      referenceId: "TX-261123-AB1", deliveryStatus: "placed", totalAmount: 60, amountPaid: 0,
    });
    const late = await send(h, pay(order.orderId));
    expect(late.status).toBe(200);
    expect(late.body.payment.applied).toBe("transaction");
  });

  it("cancelled order: the money is recorded on the index only", async () => {
    const h = setup();
    const order = await place(h);
    h.db.put(`businesses/${SHOP}/raw_submissions/sub1`, {
      ...h.db.get(`businesses/${SHOP}/raw_submissions/sub1`), status: "cancelled",
    });
    const r = await send(h, pay(order.orderId));
    expect(r.status).toBe(200);
    expect(r.body.payment.applied).toBe("none");
  });

  it("validates the body, requires an Idempotency-Key, and hides other callers' orders", async () => {
    const h = setup();
    const order = await place(h);
    expect((await send(h, pay(order.orderId, { status: "refunded" }))).status).toBe(400);
    expect((await send(h, pay(order.orderId, { method: "bitcoin" }))).status).toBe(400);
    expect((await send(h, pay(order.orderId, { amountCentavos: 12.5 }))).status).toBe(400);
    expect((await send(h, pay(order.orderId, { reference: "x" }))).status).toBe(400);
    const noKey = await send(h, { ...pay(order.orderId), idempotencyKey: null });
    expect(noKey.status).toBe(400);
    expect((await send(h, pay("sro_000000000000000000000000"))).status).toBe(404);
    expect((await send(h, pay("nope"))).status).toBe(404);
  });

  it("same Idempotency-Key replays the stored response", async () => {
    const h = setup();
    const order = await place(h);
    const a = await send(h, pay(order.orderId, {}, "rmpay-same-key-1"));
    const b = await send(h, pay(order.orderId, {}, "rmpay-same-key-1"));
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(b.body).toEqual(a.body);
  });
});
