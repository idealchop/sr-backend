/**
 * Partner station wallet settlement for completed River Mobile orders.
 *
 * - Online-paid completed order -> credits exact provider base price (+providerBasePesos).
 * - COD completed order -> debits River's margin (-riverMarginPesos); negative balances are allowed
 *   and offset by future online-paid credits (never clamped to 0).
 * - Idempotent per (orderId, kind) so duplicate triggers never double-post.
 */
import type { Firestore } from "firebase-admin/firestore";

export type PartnerStationWalletTx = {
  id: string;
  kind: "added" | "deducted";
  amountPesos: number;
  createdAt: string;
  label: string;
};

export type PartnerStationWalletDoc = {
  balancePesos: number;
  transactions: PartnerStationWalletTx[];
};

export type SettleRiverOrderWalletInput = {
  shopId: string;
  orderId: string;
  referenceId: string;
  providerBaseCentavos: number;
  riverMarginCentavos: number;
  isOnlinePaid: boolean;
  nowMs?: number;
};

export type SettleRiverOrderWalletResult =
  | { settled: false; reason: string }
  | { settled: true; txId: string; kind: "added" | "deducted"; amountPesos: number; balancePesos: number };

function roundPesos(centavos: number): number {
  return Math.round(centavos) / 100;
}

function readBalancePesos(raw: unknown): number {
  const n = Number(raw);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
}

export async function settleRiverOrderWallet(
  db: Firestore,
  input: SettleRiverOrderWalletInput,
): Promise<SettleRiverOrderWalletResult> {
  const base = Math.max(0, Math.round(input.providerBaseCentavos));
  const margin = Math.max(0, Math.round(input.riverMarginCentavos));
  const kind: "added" | "deducted" = input.isOnlinePaid ? "added" : "deducted";
  const centavos = input.isOnlinePaid ? base : margin;
  if (centavos <= 0) return { settled: false, reason: "zero_amount" };

  const txId = input.isOnlinePaid
    ? `river-credit-${input.orderId}`
    : `river-cod-debit-${input.orderId}`;
  const amountPesos = roundPesos(centavos);
  const delta = input.isOnlinePaid ? amountPesos : -amountPesos;
  const label = input.isOnlinePaid
    ? `River order ${input.referenceId}`
    : `River COD margin · ${input.referenceId}`;
  const createdAt = new Date(input.nowMs ?? Date.now()).toISOString();
  const bizRef = db.collection("businesses").doc(input.shopId);

  return db.runTransaction(async (t) => {
    const snap = await t.get(bizRef);
    if (!snap.exists) return { settled: false, reason: "shop_not_found" } as const;
    const data = (snap.data() || {}) as Record<string, unknown>;
    const rawWallet = (data.partnerStationWallet || {}) as Record<string, unknown>;
    const existingTxs = Array.isArray(rawWallet.transactions)
      ? (rawWallet.transactions as PartnerStationWalletTx[])
      : [];
    if (existingTxs.some((row) => row && row.id === txId)) {
      return { settled: false, reason: "already_settled" } as const;
    }
    const prevBalance = readBalancePesos(rawWallet.balancePesos);
    // Negative balances are intentionally preserved for COD margin debits.
    const nextBalance = Math.round((prevBalance + delta) * 100) / 100;
    const nextTx: PartnerStationWalletTx = {
      id: txId,
      kind,
      amountPesos,
      createdAt,
      label,
    };
    const nextWallet: PartnerStationWalletDoc = {
      balancePesos: nextBalance,
      transactions: [nextTx, ...existingTxs],
    };
    t.update(bizRef, { partnerStationWallet: nextWallet });
    return {
      settled: true,
      txId,
      kind,
      amountPesos,
      balancePesos: nextBalance,
    } as const;
  });
}
