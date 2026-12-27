/**
 * River Partner API v1 (River Bridge <-> Smart Refill) runtime configuration.
 *
 * Safety: the API and its webhooks only run against the dev databases `riverdb-dev`
 * and `smartrefilldb-dev` unless prod is
 * explicitly enabled with RIVER_BRIDGE_PROD_ENABLED=true. The shared Express app is
 * mounted on both smartrefillV3Api and smartrefillV3ApiDev, so on the prod function
 * every `/river/v1/*` path returns 404 until prod is switched on.
 */
import {
  isSmartrefillDeployedDevTier,
  resolveFirestoreDatabaseId,
} from "../config/dev-tier";

export type RiverEnv = "dev" | "prod";

export const RIVER_API_VERSION = "v1";
/** River registry app id (River-Mobile-App functions/src/registry.ts). */
export const RIVER_APP_ID = "smart_refill";
export const RIVER_MOUNT_PATH = "/river/v1";

/** Hard limits from the Bridge plan (shared across River Apps). */
export const RIVER_LIMITS = {
  maxBodyBytes: 16 * 1024,
  timestampSkewSeconds: 5 * 60,
  nonceTtlSeconds: 10 * 60,
  idempotencyTtlSeconds: 24 * 60 * 60,
  auditTtlDays: 90,
  webhookEventTtlDays: 30,
  idempotencyKeyMin: 8,
  idempotencyKeyMax: 128,
  maxActiveSecretVersions: 2,
  notesMaxChars: 500,
  maxOpenOrdersPerCustomerPerShop: 3,
  /** Bridge signs paths relative to the partner base: `/v1/...` (registry apiPrefix). */
  signedPathMountPrefix: "/river",
} as const;

export const RIVER_COLLECTIONS = {
  nonces: "river_bridge_nonces",
  idempotency: "river_bridge_idempotency",
  audit: "river_bridge_audit_logs",
  orders: "river_bridge_orders",
  webhookEvents: "river_bridge_webhook_events",
} as const;

export const RIVER_SCOPES = {
  shopsRead: "shops:read",
  ordersRead: "orders:read",
  ordersWrite: "orders:write",
} as const;

export type RiverRuntimeConfig = {
  enabled: boolean;
  env: RiverEnv;
  databaseId: string;
  /** Secret Manager secret ids (not values). */
  requestSecretId: string;
  webhookSecretId: string;
  projectId: string;
  /** True only in the emulator / unit tests (allows env-provided keyrings and plain HTTP). */
  emulator: boolean;
};

function truthy(v: string | undefined): boolean {
  const s = String(v ?? "").trim().toLowerCase();
  return s === "true" || s === "1" || s === "yes";
}

/**
 * Prod databases River may run on, each tied to its own project:
 * legacy `riverdb` (aquaflow-management-suite) and `smartrefilldb` (smartrefill-app).
 */
export const RIVER_PROD_DATABASES: Readonly<Record<string, string>> = {
  riverdb: "aquaflow-management-suite",
  smartrefilldb: "smartrefill-app",
};

/**
 * Dev/prod guard. Returns enabled=false unless:
 * - the instance resolves to a dev database, `riverdb-dev` or `smartrefilldb-dev` (Dev tier), or
 * - prod is explicitly enabled AND the instance resolves to a River prod database
 *   in its own project (`riverdb` on aquaflow, `smartrefilldb` on smartrefill-app), or
 * - running in the emulator with RIVER_BRIDGE_ENABLED=true.
 * RIVER_BRIDGE_ENABLED=false always turns it off (kill switch).
 */
export function resolveRiverRuntimeConfig(
  env: NodeJS.ProcessEnv = process.env,
): RiverRuntimeConfig {
  const databaseId = resolveFirestoreDatabaseId();
  const devTier = isSmartrefillDeployedDevTier();
  const emulator = truthy(env.FUNCTIONS_EMULATOR);
  const riverEnv: RiverEnv =
    devTier || databaseId === "riverdb-dev" || databaseId === "smartrefilldb-dev" ? "dev" : "prod";
  const projectId =
    env.GCLOUD_PROJECT?.trim() ||
    env.SMARTREFILL_FIREBASE_PROJECT_ID?.trim() ||
    "aquaflow-management-suite";
  const killSwitch = String(env.RIVER_BRIDGE_ENABLED ?? "").trim().toLowerCase() === "false";

  let enabled = false;
  if (!killSwitch) {
    if (databaseId === "riverdb-dev" || databaseId === "smartrefilldb-dev") {
      enabled = true;
    } else if (emulator && truthy(env.RIVER_BRIDGE_ENABLED)) {
      enabled = true;
    } else if (
      riverEnv === "prod" &&
      RIVER_PROD_DATABASES[databaseId] === projectId &&
      truthy(env.RIVER_BRIDGE_PROD_ENABLED)
    ) {
      enabled = true;
    }
  }

  return {
    enabled,
    env: riverEnv,
    databaseId,
    requestSecretId:
      env.RIVER_BRIDGE_REQUEST_SECRET_ID?.trim() || `bridge-to-smart_refill-${riverEnv}`,
    webhookSecretId:
      env.RIVER_BRIDGE_WEBHOOK_SECRET_ID?.trim() || `smart_refill-to-bridge-${riverEnv}`,
    projectId,
    emulator,
  };
}

/** Webhooks run only where the API runs, and can be paused separately. */
export function isRiverWebhookEmitEnabled(
  config: RiverRuntimeConfig,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!config.enabled) return false;
  return String(env.RIVER_BRIDGE_WEBHOOKS_ENABLED ?? "").trim().toLowerCase() !== "false";
}
