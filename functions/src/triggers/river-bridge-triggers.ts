import { onDocumentWritten } from "firebase-functions/v2/firestore";
import { PROD_TRIGGER_DATABASE } from "../config/project-env";
import {
  onRiverSubmissionWritten,
  onRiverTransactionWritten,
} from "../river-bridge";

/**
 * River Bridge status webhooks on the prod database (smartrefilldb on smartrefill-app).
 * They no-op unless River prod is switched on (RIVER_BRIDGE_PROD_ENABLED=true and a River
 * prod database in its own project; see river-config.ts). Non-River docs return with
 * no reads. RIVER_BRIDGE_WEBHOOKS_ENABLED=false pauses them.
 */
export const riverBridgeSubmissionWebhook = onDocumentWritten(
  {
    document: "businesses/{businessId}/raw_submissions/{submissionId}",
    database: PROD_TRIGGER_DATABASE,
    region: "asia-southeast1",
    retry: false,
    // 256MiB OOMs at startup (whole v3 bundle loads).
    memory: "512MiB",
  },
  async (event) => {
    await onRiverSubmissionWritten(
      event as unknown as Parameters<typeof onRiverSubmissionWritten>[0],
    );
  },
);

export const riverBridgeTransactionWebhook = onDocumentWritten(
  {
    document: "businesses/{businessId}/transactions/{transactionId}",
    database: PROD_TRIGGER_DATABASE,
    region: "asia-southeast1",
    retry: false,
    memory: "512MiB",
  },
  async (event) => {
    await onRiverTransactionWritten(
      event as unknown as Parameters<typeof onRiverTransactionWritten>[0],
    );
  },
);
