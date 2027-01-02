import { describe, expect, it } from "vitest";
import { settleRiverOrderWallet } from "../../../river-bridge/river-wallet-service";

function makeFakeDb(initial: Record<string, Record<string, unknown>>) {
  const docs = new Map<string, Record<string, unknown>>(
    Object.entries(initial).map(([k, v]) => [k, structuredClone(v)]),
  );
  return {
    docs,
    collection: (col: string) => ({
      doc: (id: string) => ({
        __path: `${col}/${id}`,
      }),
    }),
    runTransaction: async <T>(fn: (t: any) => Promise<T>): Promise<T> => {
      const tx = {
        get: async (ref: { __path: string }) => {
          const data = docs.get(ref.__path);
          return { exists: data !== undefined, data: () => (data ? structuredClone(data) : undefined) };
        },
        update: (ref: { __path: string }, patch: Record<string, unknown>) => {
          const cur = docs.get(ref.__path) || {};
          docs.set(ref.__path, { ...cur, ...structuredClone(patch) });
        },
      };
      return fn(tx);
    },
  } as any;
}

describe("settleRiverOrderWallet", () => {
  it("credits exact provider base price on online-paid completed order and is idempotent", async () => {
    const db = makeFakeDb({
      "businesses/river-station-gsis": { partnerStationWallet: { balancePesos: 100, transactions: [] } },
    });

    const first = await settleRiverOrderWallet(db, {
      shopId: "river-station-gsis",
      orderId: "sro_0001",
      referenceId: "SR-1001",
      providerBaseCentavos: 3500,
      riverMarginCentavos: 3000,
      isOnlinePaid: true,
      nowMs: Date.parse("2027-01-02T04:00:00Z"),
    });
    expect(first).toEqual({
      settled: true,
      txId: "river-credit-sro_0001",
      kind: "added",
      amountPesos: 35,
      balancePesos: 135,
    });

    const dup = await settleRiverOrderWallet(db, {
      shopId: "river-station-gsis",
      orderId: "sro_0001",
      referenceId: "SR-1001",
      providerBaseCentavos: 3500,
      riverMarginCentavos: 3000,
      isOnlinePaid: true,
    });
    expect(dup).toEqual({ settled: false, reason: "already_settled" });
  });

  it("debits River margin on COD completed order and allows negative balance without clamping to 0", async () => {
    const db = makeFakeDb({
      "businesses/river-station-gsis": { partnerStationWallet: { balancePesos: 10, transactions: [] } },
    });

    const cod = await settleRiverOrderWallet(db, {
      shopId: "river-station-gsis",
      orderId: "sro_0002",
      referenceId: "SR-1002",
      providerBaseCentavos: 3500,
      riverMarginCentavos: 3000,
      isOnlinePaid: false,
      nowMs: Date.parse("2027-01-02T04:05:00Z"),
    });
    expect(cod).toEqual({
      settled: true,
      txId: "river-cod-debit-sro_0002",
      kind: "deducted",
      amountPesos: 30,
      balancePesos: -20,
    });

    const online = await settleRiverOrderWallet(db, {
      shopId: "river-station-gsis",
      orderId: "sro_0003",
      referenceId: "SR-1003",
      providerBaseCentavos: 3500,
      riverMarginCentavos: 3000,
      isOnlinePaid: true,
      nowMs: Date.parse("2027-01-02T04:10:00Z"),
    });
    expect(online).toEqual({
      settled: true,
      txId: "river-credit-sro_0003",
      kind: "added",
      amountPesos: 35,
      balancePesos: 15,
    });
  });
});
