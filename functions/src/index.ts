import { onRequest } from "firebase-functions/v2/https";
import { resolveApiSecretNames } from "./config/api-secrets";
import { api, app } from "./index-api";

// Brevo: production reads SMARTREFILL_BREVO_API_KEY from Secret Manager via `secrets` below.
// Local: SMARTREFILL_ENV_DEV=true + keys and APP_BASE_URL in functions/.env — never set
// SMARTREFILL_ENV_DEV on deployed functions (prod links always use https://app.smartrefill.io).

export { app };

export const smartrefillV3Api = onRequest(
  {
    region: "asia-southeast1",
    cors: true,
    // River AI Buddy + agent turns load workspace snapshots (customers/txs/inventory).
    // Default 256MiB OOMs under those paths and returns opaque HTTP 500s to the client.
    memory: "1GiB",
    timeoutSeconds: 120,
    secrets: resolveApiSecretNames(),
  },
  api,
);

/** Dev tier HTTP API (riverdb-dev). Additive — does not replace smartrefillV3Api. */
export { smartrefillV3ApiDev } from "./dev/smartrefill-v3-api-dev";

export { purgeExpiredProactiveScheduleWeekSnapshots } from
  "./jobs/purge-proactive-schedule-snapshots";
export { generateForecastScheduleWeek } from "./jobs/generate-forecast-schedule-week";
export { scoreForecastScheduleWeek } from "./jobs/score-forecast-schedule-week";
export { purgeExpiredTeamChats } from "./jobs/purge-expired-team-chats";
export { backfillCustomerLastFulfilled } from "./jobs/backfill-customer-last-fulfilled";
export { reconcileAnalyticsSnapshots } from "./jobs/reconcile-analytics-snapshots";
export { processAnalyticsMaterializeQueue } from
  "./jobs/process-analytics-materialize-queue";
export { dormantDigestNotification } from "./jobs/dormant-digest-notification";
export { morningOwnerIntelligence } from "./jobs/morning-owner-intelligence";
export { inactiveAccountDeactivation } from "./jobs/inactive-account-deactivation";
export { proactiveInsightPushNotification } from "./jobs/proactive-insight-push-notification";
export { pmRecurrenceScheduler } from "./jobs/pm-recurrence-scheduler";
export { subscriptionAutoRenewScheduler } from "./jobs/subscription-auto-renew-scheduler";
// Community dispatch expire cron DISABLED (feature idle). Runner kept for re-enable:
// export { communityDispatchExpireOffers } from "./jobs/community-dispatch-expire-offers";
// Also set COMMUNITY_DISPATCH_EXPIRE_ENABLED=1 on the function when re-exporting.
export {
  runCommunityDispatchExpireOffers,
  isCommunityDispatchExpireEnabled,
} from "./jobs/community-dispatch-expire-offers";
export { guestWebinarReminders } from "./jobs/guest-webinar-reminders";
export { webinarRegistrationOpenNotices } from "./jobs/webinar-registration-open-notices";
export { ownerDataWarehouseExport } from "./jobs/owner-data-warehouse-export";
export { onSubscriptionUpdated } from "./triggers/subscription-triggers";
export {
  riverBridgeSubmissionWebhook,
  riverBridgeTransactionWebhook,
} from "./triggers/river-bridge-triggers";

/** Optional Dev schedulers/triggers — empty unless DEPLOY_DEV_JOBS=1 (see deploy.sh). */
export * from "./dev/dev-jobs-exports";
