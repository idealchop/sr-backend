/**
 * Deployed Dev tier (same Firebase project, dev database).
 * Detected from Cloud Function name (`*Dev`) — do not set SMARTREFILL_ENV_DEV on these.
 * Project / database / URL values come from config/project-env.ts (env-driven).
 */
import {
  resolveDevApiUrl,
  resolveDevInAppOrigin,
  resolveDevMarketingOrigin,
  resolveProdApiUrl,
  resolveTierDatabaseId,
} from "./project-env";

/** Hosted Dev in-app origin (env `SMARTREFILL_DEV_APP_ORIGIN`, else App Hosting default host). */
export const DEV_IN_APP_ORIGIN = resolveDevInAppOrigin();

export const DEV_MARKETING_ORIGIN = resolveDevMarketingOrigin();

export const DEV_API_URL = resolveDevApiUrl();

/**
 * Function name for tier detection. Gen2 `FUNCTION_TARGET` keeps the export's casing
 * (`smartrefillV3ApiDev`); Cloud Run `K_SERVICE` is lower-cased (`smartrefillv3apidev`).
 */
function cloudFunctionNameIsDev(): boolean {
  const target = process.env.FUNCTION_TARGET?.trim();
  if (target) return /Dev$/.test(target);
  const service = process.env.K_SERVICE?.trim();
  return !!service && /dev$/i.test(service);
}

/** True when this Cloud Run / Functions instance is a *Dev export. */
export function isSmartrefillDeployedDevTier(): boolean {
  if (
    String(process.env.SMARTREFILL_DEPLOY_TIER || "")
      .trim()
      .toLowerCase() === "dev"
  ) {
    return true;
  }
  return cloudFunctionNameIsDev();
}

/**
 * Firestore database for this instance.
 * *Dev Cloud Functions use SMARTREFILL_FIRESTORE_DB_DEV (legacy default riverdb-dev) and
 * ignore SMARTREFILL_FIRESTORE_DB (no local .env bleed-through).
 * Otherwise SMARTREFILL_FIRESTORE_DB (legacy default riverdb).
 * Deployed functions throw if the id doesn't match their tier (see project-env.ts).
 */
export function resolveFirestoreDatabaseId(): string {
  return resolveTierDatabaseId(isSmartrefillDeployedDevTier() ? "dev" : "prod");
}

export function resolvePublicApiBaseUrl(): string {
  const fromEnv = process.env.PUBLIC_API_BASE_URL?.trim();
  if (fromEnv) return fromEnv;
  return isSmartrefillDeployedDevTier() ? resolveDevApiUrl() : resolveProdApiUrl();
}

/**
 * Dev schedulers/triggers are opt-in: they only run when SMARTREFILL_DEV_JOBS_ENABLED is
 * explicitly true (matches the "skipped — SMARTREFILL_DEV_JOBS_ENABLED is not true" log and
 * keeps rehearsal / new-project deploys from running jobs against copied data).
 */
export function isDevJobsEnabled(): boolean {
  const raw = process.env.SMARTREFILL_DEV_JOBS_ENABLED;
  if (raw === undefined || raw === "") return false;
  const s = String(raw).trim().toLowerCase();
  return s === "true" || s === "1" || s === "yes";
}
