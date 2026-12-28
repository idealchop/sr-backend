import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../../config/firebase-admin", async () => {
  const { FakeFirestore } = await import("../../river-bridge/fake-firestore");
  return { db: new FakeFirestore(), FieldValue: { serverTimestamp: () => "ts" } };
});
vi.mock("../../../../services/observability/logging/logger", () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
  logAuditEvent: vi.fn(),
}));
vi.mock("../../../../services/transactions/add-transaction", () => ({
  addTransaction: vi.fn(),
}));

import { db } from "../../../../config/firebase-admin";
import type { FakeFirestore } from "../../river-bridge/fake-firestore";
import {
  assignFromVolumeLoad,
  cancelVolumeLoad,
  createVolumeLoad,
  getVolumeLoad,
  listVolumeLoads,
  logVolumeLoadReturn,
  releaseVolumeLoadTransaction,
  VolumeLoadError,
} from "../../../../services/transactions/volume-load-service";

const fake = db as unknown as FakeFirestore;
const BIZ = "biz-1";

let txSeq = 0;
const addTx = vi.fn(async (_biz: string, tx: Record<string, unknown>) => ({
  transaction: { id: `tx-${++txSeq}`, ...tx } as never,
  created: true,
}));

async function newLoad() {
  return createVolumeLoad(
    BIZ,
    {
      label: "Route A",
      riderId: "r1",
      riderName: "Ben",
      items: [
        { waterTypeId: "round", name: "Round Refill", unitPrice: 30, loadedQty: 20 },
        { waterTypeId: "slim", name: "Slim Refill", unitPrice: 25, loadedQty: 10 },
      ],
    },
    { uid: "u1", name: "Owner" },
  );
}

async function expectError(p: Promise<unknown>, code: string) {
  const err = await p.then(() => null, (e) => e);
  expect(err).toBeInstanceOf(VolumeLoadError);
  expect((err as VolumeLoadError).code).toBe(code);
}

describe("volume-load-service", () => {
  beforeEach(() => {
    fake.store.clear();
    fake.queries.length = 0;
    addTx.mockClear();
    txSeq = 0;
  });

  it("creates an active load with totals and no customer", async () => {
    const load = await newLoad();
    expect(load.referenceId).toMatch(/^VL-\d{6}-[A-Z0-9]{4}$/);
    expect(load.status).toBe("active");
    expect(load.totalLoaded).toBe(30);
    expect(load.totalRemaining).toBe(30);
    expect(load.items.map((i) => [i.waterTypeId, i.assignedQty, i.returnedQty])).toEqual([
      ["round", 0, 0],
      ["slim", 0, 0],
    ]);
    const stored = await getVolumeLoad(BIZ, load.id);
    expect(stored?.label).toBe("Route A");
    expect(stored).not.toHaveProperty("customerId");
  });

  it("keeps the area (customer group) on an area load and omits it otherwise", async () => {
    const load = await createVolumeLoad(BIZ, {
      areaId: " grp-1 ",
      areaName: " Brgy. Malanday ",
      items: [{ waterTypeId: "round", name: "Round Refill", unitPrice: 30, loadedQty: 12 }],
    });
    const stored = await getVolumeLoad(BIZ, load.id);
    expect(stored?.areaId).toBe("grp-1");
    expect(stored?.areaName).toBe("Brgy. Malanday");
    expect(stored?.totalRemaining).toBe(12);
    const plain = await getVolumeLoad(BIZ, (await newLoad()).id);
    expect(plain).not.toHaveProperty("areaId");
    expect(plain).not.toHaveProperty("areaName");
  });

  it("merges duplicate products and rejects empty / zero qty loads", async () => {
    const load = await createVolumeLoad(BIZ, {
      items: [
        { name: "Round Refill", unitPrice: 30, loadedQty: 5 },
        { name: "Round Refill", unitPrice: 30, loadedQty: 3 },
      ],
    });
    expect(load.items).toHaveLength(1);
    expect(load.totalLoaded).toBe(8);
    await expectError(createVolumeLoad(BIZ, { items: [] }), "INVALID_ITEMS");
    await expectError(
      createVolumeLoad(BIZ, { items: [{ name: "Round", unitPrice: 30, loadedQty: 0 }] }),
      "INVALID_ITEMS",
    );
  });

  it("assigns partial qty to multiple customers via normal deliveries", async () => {
    const load = await newLoad();
    const a = await assignFromVolumeLoad(
      BIZ,
      load.id,
      {
        customerId: "c1",
        customerName: "Ana",
        items: [{ waterTypeId: "round", qty: 5 }],
        amountPaid: 150,
        paymentMethod: "acct_GCash-01",
      },
      { uid: "u1" },
      { addTransaction: addTx },
    );
    const b = await assignFromVolumeLoad(
      BIZ,
      load.id,
      {
        customerId: "c2",
        customerName: "Bea",
        items: [
          { waterTypeId: "round", qty: 3 },
          { waterTypeId: "slim", qty: 2 },
        ],
        unitPrices: { round: 28 },
        paymentMethod: "drop table; --",
        deliveryStatus: "pending",
      },
      { uid: "u1" },
      { addTransaction: addTx },
    );

    expect(addTx).toHaveBeenCalledTimes(2);
    const first = addTx.mock.calls[0][1] as Record<string, any>;
    expect(first).toMatchObject({
      type: "delivery",
      customerId: "c1",
      volumeLoadId: load.id,
      riderId: "r1",
      totalAmount: 150,
      amountPaid: 150,
      paymentMethod: "acct_GCash-01",
      deliveryStatus: "delivered",
    });
    expect(first.waterRefills).toEqual([
      expect.objectContaining({ waterTypeId: "round", quantity: 5, unitPrice: 30, subtotal: 150 }),
    ]);
    const second = addTx.mock.calls[1][1] as Record<string, any>;
    expect(second.totalAmount).toBe(3 * 28 + 2 * 25);
    expect(second.amountPaid).toBe(0);
    expect(second.paymentMethod).toBe("cash");
    expect(second.deliveryStatus).toBe("delivered");

    expect(a.transaction.id).toBe("tx-1");
    const stored = await getVolumeLoad(BIZ, load.id);
    expect(stored?.totalAssigned).toBe(10);
    expect(stored?.totalRemaining).toBe(20);
    expect(stored?.items.find((i) => i.waterTypeId === "round")?.assignedQty).toBe(8);
    expect(stored?.items.find((i) => i.waterTypeId === "slim")?.assignedQty).toBe(2);
    expect(stored?.assignedTransactionIds).toEqual(["tx-1", "tx-2"]);
    expect(stored?.assignments.map((x) => [x.customerName, x.totalQty])).toEqual([
      ["Ana", 5],
      ["Bea", 5],
    ]);
    expect(b.load.status).toBe("active");
  });

  it("rejects over-assignment without creating a delivery", async () => {
    const load = await newLoad();
    await expectError(
      assignFromVolumeLoad(
        BIZ,
        load.id,
        { customerId: "c1", items: [{ waterTypeId: "slim", qty: 11 }] },
        {},
        { addTransaction: addTx },
      ),
      "OVER_ASSIGN",
    );
    expect(addTx).not.toHaveBeenCalled();
    const stored = await getVolumeLoad(BIZ, load.id);
    expect(stored?.totalAssigned).toBe(0);
    await expectError(
      assignFromVolumeLoad(BIZ, load.id, { items: [{ waterTypeId: "slim", qty: 1 }] }, {}, {
        addTransaction: addTx,
      }),
      "CUSTOMER_REQUIRED",
    );
  });

  it("releases the reservation when the delivery fails", async () => {
    const load = await newLoad();
    const failing = vi.fn(async () => {
      throw new Error("INSUFFICIENT_STOCK");
    });
    await expect(
      assignFromVolumeLoad(
        BIZ,
        load.id,
        { customerId: "c1", items: [{ waterTypeId: "round", qty: 4 }] },
        {},
        { addTransaction: failing },
      ),
    ).rejects.toThrow("INSUFFICIENT_STOCK");
    const stored = await getVolumeLoad(BIZ, load.id);
    expect(stored?.totalAssigned).toBe(0);
    expect(stored?.reservedAssignmentIds).toEqual([]);
  });

  it("is idempotent for a retried assignment id", async () => {
    const load = await newLoad();
    const input = {
      customerId: "c1",
      items: [{ waterTypeId: "round", qty: 2 }],
      clientMutationId: "abc",
    };
    const sameTx = vi.fn(async () => ({ transaction: { id: "tx-same" } as never, created: false }));
    await assignFromVolumeLoad(BIZ, load.id, input, {}, { addTransaction: sameTx });
    await assignFromVolumeLoad(BIZ, load.id, input, {}, { addTransaction: sameTx });
    const stored = await getVolumeLoad(BIZ, load.id);
    expect(stored?.totalAssigned).toBe(2);
    expect(stored?.assignedTransactionIds).toEqual(["tx-same"]);
    expect((sameTx.mock.calls[0] as unknown[])[1]).toMatchObject({
      clientMutationId: `vl_${load.id}_abc`,
    });
  });

  it("logs partial and full returns, rejects over-return, then completes", async () => {
    const load = await newLoad();
    await assignFromVolumeLoad(
      BIZ,
      load.id,
      { customerId: "c1", items: [{ waterTypeId: "round", qty: 15 }] },
      {},
      { addTransaction: addTx },
    );
    const partial = await logVolumeLoadReturn(
      BIZ,
      load.id,
      { items: [{ waterTypeId: "round", qty: 2 }], reason: "Not home" },
      { uid: "u2", name: "Ben" },
    );
    expect(partial.totalReturned).toBe(2);
    expect(partial.totalRemaining).toBe(13);
    expect(partial.status).toBe("active");
    expect(partial.returnLogs).toHaveLength(1);
    expect(partial.returnLogs[0]).toMatchObject({
      totalReturned: 2,
      reason: "Not home",
      loggedByUid: "u2",
      items: [{ waterTypeId: "round", name: "Round Refill", qty: 2 }],
    });

    await expectError(
      logVolumeLoadReturn(BIZ, load.id, { items: [{ waterTypeId: "round", qty: 4 }] }),
      "OVER_RETURN",
    );

    const full = await logVolumeLoadReturn(BIZ, load.id, {
      items: [
        { waterTypeId: "round", qty: 3 },
        { waterTypeId: "slim", qty: 10 },
      ],
    });
    expect(full.totalAssigned + full.totalReturned).toBe(full.totalLoaded);
    expect(full.totalRemaining).toBe(0);
    expect(full.status).toBe("completed");
    expect(full.returnLogs).toHaveLength(2);

    await expectError(
      assignFromVolumeLoad(
        BIZ,
        load.id,
        { customerId: "c9", items: [{ waterTypeId: "round", qty: 1 }] },
        {},
        { addTransaction: addTx },
      ),
      "LOAD_COMPLETED",
    );
  });

  it("completes when the last gallons are assigned", async () => {
    const load = await newLoad();
    const out = await assignFromVolumeLoad(
      BIZ,
      load.id,
      {
        customerId: "c1",
        items: [
          { waterTypeId: "round", qty: 20 },
          { waterTypeId: "slim", qty: 10 },
        ],
      },
      {},
      { addTransaction: addTx },
    );
    expect(out.load.status).toBe("completed");
    expect(out.load.totalRemaining).toBe(0);
  });

  it("gives gallons back when a child delivery is deleted", async () => {
    const load = await newLoad();
    await assignFromVolumeLoad(
      BIZ,
      load.id,
      { customerId: "c1", items: [{ waterTypeId: "round", qty: 20 }, { waterTypeId: "slim", qty: 10 }] },
      {},
      { addTransaction: addTx },
    );
    await releaseVolumeLoadTransaction(BIZ, load.id, "tx-1");
    const stored = await getVolumeLoad(BIZ, load.id);
    expect(stored?.status).toBe("active");
    expect(stored?.totalRemaining).toBe(30);
    expect(stored?.assignments).toEqual([]);
  });

  it("cancels only loads without assignments", async () => {
    const load = await newLoad();
    const other = await newLoad();
    await assignFromVolumeLoad(
      BIZ,
      other.id,
      { customerId: "c1", items: [{ waterTypeId: "round", qty: 1 }] },
      {},
      { addTransaction: addTx },
    );
    expect((await cancelVolumeLoad(BIZ, load.id)).status).toBe("cancelled");
    await expectError(cancelVolumeLoad(BIZ, other.id), "HAS_ASSIGNMENTS");
    await expectError(
      logVolumeLoadReturn(BIZ, load.id, { items: [{ waterTypeId: "round", qty: 1 }] }),
      "LOAD_CANCELLED",
    );
  });

  it("lists with a bounded limit and status filter", async () => {
    await newLoad();
    const done = await newLoad();
    await logVolumeLoadReturn(BIZ, done.id, {
      items: [
        { waterTypeId: "round", qty: 20 },
        { waterTypeId: "slim", qty: 10 },
      ],
    });
    const active = await listVolumeLoads(BIZ, { status: "active", limit: 9999 });
    expect(active).toHaveLength(1);
    const q = fake.queries.at(-1)!;
    expect(q.path).toBe(`businesses/${BIZ}/volume_loads`);
    expect(q.limit).toBe(200);
    expect(q.filters).toEqual([["status", "==", "active"]]);
    await listVolumeLoads(BIZ);
    expect(fake.queries.at(-1)!.limit).toBe(50);
  });
});
