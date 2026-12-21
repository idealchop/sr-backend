import { logger, logAuditSummary } from "../observability/logging/logger";
import { OnlineOrderLimitService } from "./online-order-limit-service";
import {
  computeStockCheckPreview,
  RawSubmissionService,
} from "./raw-submission-service";
import { RawSubmissionProcessor } from "./raw-submission-processor";
import type { RawSubmission } from "./raw-submission-types";

/** Written to processedByUid / audit when the station did not accept by hand. */
export const AUTO_ACCEPT_ACTOR = "system:auto_accept";

/**
 * QR delivery orders (station QR `/order`) and per-suki customer link (`/suki`) orders are
 * accepted as soon as the customer places them, so nobody waits for staff triage.
 *
 * Left for manual review: counter walk-ins (queue), River Mobile orders, community
 * (Messenger / WhatsApp / Viber) orders, and non-order submissions (payments, completion,
 * profile updates).
 * @param {Pick<RawSubmission, "submissionType" | "payload" | "metadata">} submission
 * @return {boolean}
 */
export function isAutoAcceptEligible(
  submission: Pick<RawSubmission, "submissionType" | "payload" | "metadata">,
): boolean {
  if (submission.submissionType !== "PLACE_ORDER") return false;
  if (submission.payload?.type === "walkin") return false;
  if (submission.metadata?.portalOrderKind === "walkin") return false;
  const channel = submission.metadata?.sourceChannel;
  return channel === undefined || channel === "customer_link";
}

export type AutoAcceptResult =
  | { accepted: true }
  | { accepted: false; reason: string };

/**
 * Runs the same accept path as the station's manual Accept (POST /raw-submissions/:id/accept):
 * creates the delivery transaction, links/creates the customer and marks the submission
 * processed. Anything the manual Accept would block (plan limit, low stock, customer cap,
 * errors) leaves the order pending_review so staff can still review it.
 * @param {string} businessId
 * @param {string} submissionId
 * @return {Promise<AutoAcceptResult>}
 */
export async function autoAcceptPortalOrder(
  businessId: string,
  submissionId: string,
): Promise<AutoAcceptResult> {
  try {
    const submission = await RawSubmissionService.getOne(businessId, submissionId);
    if (!submission || submission.status !== "pending_review") {
      return { accepted: false, reason: "not_pending" };
    }
    if (!isAutoAcceptEligible(submission)) {
      return { accepted: false, reason: "not_eligible" };
    }
    if (!(await OnlineOrderLimitService.staffCanAccessSubmission(businessId, submission))) {
      return { accepted: false, reason: "over_online_order_limit" };
    }
    const stock = await computeStockCheckPreview(businessId, submission.payload);
    if (!stock.ok) {
      return { accepted: false, reason: "insufficient_stock" };
    }

    await RawSubmissionProcessor.accept(businessId, submission, AUTO_ACCEPT_ACTOR);

    await logAuditSummary(
      "RAW_SUBMISSION_ACCEPTED",
      businessId,
      `Auto-accepted ${submission.submissionType} for ${submission.customerId}`.slice(0, 100),
      {
        submissionId,
        customerId: submission.customerId,
        userId: AUTO_ACCEPT_ACTOR,
        autoAccepted: true,
      },
    ).catch(() => undefined);

    logger.info("raw_submission auto accepted", {
      businessId,
      submissionId,
      referenceId: submission.referenceId,
      sourceChannel: submission.metadata?.sourceChannel ?? "qr_portal",
    });
    return { accepted: true };
  } catch (err) {
    logger.warn("raw_submission auto accept failed; left for staff review", {
      businessId,
      submissionId,
      error: err instanceof Error ? err.message : String(err),
    });
    return { accepted: false, reason: "error" };
  }
}
