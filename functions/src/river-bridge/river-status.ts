/**
 * Smart Refill internal statuses -> shared River status set.
 *
 * raw_submissions (owner Incoming queue):
 *   pending_review                      -> requested
 *   processed (accepted into ledger)    -> accepted (then follows the transaction)
 *   cancelled/rejected by the customer  -> cancelled   (rejectReason starts with CANCEL_REQUEST)
 *   cancelled/rejected by the station   -> declined
 * transactions (deliveryStatus):
 *   pending | placed                    -> accepted
 *   in-transit                          -> in_progress
 *   delivered | collected | completed   -> completed
 *   failed | cancelled                  -> cancelled
 * `ready` (ready for pickup) is never emitted: Smart Refill River orders are delivery only.
 */
export type RiverOrderStatus =
  | "requested"
  | "accepted"
  | "in_progress"
  | "ready"
  | "completed"
  | "declined"
  | "cancelled";

export const RIVER_TERMINAL_STATUSES: ReadonlySet<RiverOrderStatus> = new Set([
  "completed",
  "declined",
  "cancelled",
]);

export const RIVER_OPEN_STATUSES: RiverOrderStatus[] = ["requested", "accepted", "in_progress"];

export type RiverStatusResult = { status: RiverOrderStatus; reasonCode?: string } | null;

export function isCustomerCancelReason(reason: unknown): boolean {
  return typeof reason === "string" && reason.startsWith("CANCEL_REQUEST");
}

export function mapSubmissionStatus(sub: {
  status?: unknown;
  rejectReason?: unknown;
}): RiverStatusResult {
  switch (sub.status) {
  case "pending_review":
    return { status: "requested" };
  case "processed":
    return { status: "accepted" };
  case "cancelled":
  case "rejected":
    return isCustomerCancelReason(sub.rejectReason) ?
      { status: "cancelled", reasonCode: "customer_cancelled" } :
      { status: "declined", reasonCode: "station_declined" };
  default:
    return null;
  }
}

export function mapTransactionDeliveryStatus(deliveryStatus: unknown): RiverStatusResult {
  switch (deliveryStatus) {
  case "pending":
  case "placed":
    return { status: "accepted" };
  case "in-transit":
    return { status: "in_progress" };
  case "delivered":
  case "collected":
  case "completed":
    return { status: "completed" };
  case "failed":
    return { status: "cancelled", reasonCode: "delivery_failed" };
  case "cancelled":
    return { status: "cancelled" };
  default:
    return null;
  }
}

/** Forward-only: terminal statuses never change, and nothing moves back to `requested`. */
export function isAllowedTransition(
  from: RiverOrderStatus | undefined,
  to: RiverOrderStatus,
): boolean {
  if (!from) return true;
  if (from === to) return false;
  if (RIVER_TERMINAL_STATUSES.has(from)) return false;
  if (to === "requested") return false;
  if (from === "in_progress" && to === "accepted") return false;
  return true;
}

/**
 * What the station recorded at drop-off, for River's "delivered" view: gallons from
 * `waterRefills[].quantity`, the `deliveryProofUrl` photo (https only) and when it happened.
 * Only for completed orders; never invents a value.
 */
export function riverDeliveryFields(
  status: string,
  tx: Record<string, unknown> | undefined,
): { deliveredGallons?: number; deliveryProofUrl?: string; deliveredAt?: string } {
  if (status !== "completed" || !tx) return {};
  const out: { deliveredGallons?: number; deliveryProofUrl?: string; deliveredAt?: string } = {};
  if (Array.isArray(tx.waterRefills)) {
    let sum = 0;
    for (const line of tx.waterRefills) {
      const q = Number((line as { quantity?: unknown } | null)?.quantity);
      if (Number.isInteger(q) && q > 0) sum += q;
    }
    if (sum > 0) out.deliveredGallons = sum;
  }
  // Owner "Proof of Delivery" saves to attachmentUrl; River orders never carry a payment-proof
  // attachment (online or cash), so on River transactions it is the drop-off photo.
  const proof = tx.deliveryProofUrl ?? (tx.source === "river_mobile" ? tx.attachmentUrl : undefined);
  if (typeof proof === "string" && /^https:\/\//.test(proof)) out.deliveryProofUrl = proof;
  const at = toIso(tx.deliveredAt) ?? toIso(tx.updatedAt);
  if (at) out.deliveredAt = at;
  return out;
}

function toIso(v: unknown): string | undefined {
  if (!v) return undefined;
  const d = typeof (v as { toDate?: () => Date }).toDate === "function" ?
    (v as { toDate: () => Date }).toDate() :
    typeof v === "string" || v instanceof Date ? new Date(v as string) : undefined;
  return d && !Number.isNaN(d.getTime()) ? d.toISOString() : undefined;
}
