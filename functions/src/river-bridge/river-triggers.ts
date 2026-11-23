/**
 * Firestore trigger bodies that turn owner-side changes on River Mobile orders into webhooks.
 * Non-River docs return immediately with zero extra reads.
 */
import type { RiverOrderStatus } from "./river-status";
import { mapSubmissionStatus, mapTransactionDeliveryStatus } from "./river-status";
import type { EmitResult, StatusChange } from "./river-webhooks";

type Snap = { data: () => Record<string, unknown> | undefined } | undefined;
export type WrittenEvent = {
  data?: { before?: Snap; after?: Snap };
  params: Record<string, string>;
};

export type Emit = (change: StatusChange) => Promise<EmitResult>;

export async function runRiverSubmissionWritten(
  event: WrittenEvent,
  emit: Emit,
): Promise<EmitResult | null> {
  const after = event.data?.after?.data();
  if (!after) return null;
  const meta = (after.metadata || {}) as Record<string, unknown>;
  if (meta.sourceChannel !== "river_mobile") return null;
  const orderId = typeof meta.riverOrderId === "string" ? meta.riverOrderId : "";
  if (!orderId) return null;
  const before = event.data?.before?.data();
  if (before && before.status === after.status) return null;
  const mapped = mapSubmissionStatus(after);
  if (!mapped || mapped.status === "requested") return null;
  // `processed` -> accepted; the transaction trigger carries it forward from there.
  return emit({ orderId, status: mapped.status, reasonCode: mapped.reasonCode });
}

export async function runRiverTransactionWritten(
  event: WrittenEvent,
  emit: Emit,
): Promise<EmitResult | null> {
  const after = event.data?.after?.data();
  if (!after) return null;
  if (after.source !== "river_mobile") return null;
  const orderId = typeof after.riverOrderId === "string" ? after.riverOrderId : "";
  if (!orderId) return null;
  const before = event.data?.before?.data();
  if (before && before.deliveryStatus === after.deliveryStatus) return null;
  const mapped = mapTransactionDeliveryStatus(after.deliveryStatus);
  if (!mapped) return null;
  const transactionId = event.params.transactionId;
  const status: RiverOrderStatus = mapped.status;
  return emit({
    orderId, status, reasonCode: mapped.reasonCode, transactionId, transaction: after,
  });
}
