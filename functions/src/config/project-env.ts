/**
 * Per-project / per-environment configuration (Barbers.ph-style).
 *
 * Everything that names a Firebase project, Firestore database, Storage bucket or
 * public URL comes from env here. Defaults preserve the legacy
 * `aquaflow-management-suite` behaviour so nothing changes on the old project
 * until cutover. The new standalone project (`smartrefill-app`) sets its values in
 * `functions/.env.smartrefill-app` (loaded by the Firebase CLI for that project).
 *
 * Guard: a deployed Cloud Function refuses to start Firestore when its database id
 * doesn't belong to its tier (prod ↔ riverdb|smartrefilldb, dev ↔ riverdb-dev|smartrefilldb-dev).
 */

import { defineString } from "firebase-functions/params";

export const LEGACY_PROJECT_ID = "aquaflow-management-suite";
export const FUNCTIONS_REGION = "asia-southeast1";
export const LEGACY_STORAGE_BUCKET = "smartrefill-singapore";
export const LEGACY_PROD_DB = "riverdb";
export const LEGACY_DEV_DB = "riverdb-dev";
export const PROD_API_FUNCTION = "smartrefillV3Api";
export const DEV_API_FUNCTION = "smartrefillV3ApiDev";
export const DEFAULT_PUBLIC_APP_ORIGIN = "https://app.smartrefill.io";

export type SmartrefillTier = "prod" | "dev";

/** Allowed Firestore database ids per tier (deployed runtimes only). */
export const TIER_DATABASES: Record<SmartrefillTier, readonly string[]> = {
  prod: [LEGACY_PROD_DB, "smartrefilldb"],
  dev: [LEGACY_DEV_DB, "smartrefilldb-dev"],
};

type Env = NodeJS.ProcessEnv;

function clean(v: string | undefined): string | undefined {
  const s = v?.trim();
  return s ? s : undefined;
}

function stripSlash(url: string): string {
  return url.replace(/\/+$/, "");
}

/** Firebase / GCP project id the API serves (ID tokens are verified against it). */
export function resolveProjectId(env: Env = process.env): string {
  return (
    clean(env.SMARTREFILL_FIREBASE_PROJECT_ID) ||
    clean(env.GCLOUD_PROJECT) ||
    clean(env.GOOGLE_CLOUD_PROJECT) ||
    LEGACY_PROJECT_ID
  );
}

/** Firebase Storage bucket for uploads. */
export function resolveStorageBucket(env: Env = process.env): string {
  return clean(env.SMARTREFILL_FIREBASE_STORAGE_BUCKET) || LEGACY_STORAGE_BUCKET;
}

/**
 * Bucket that hosts the static brand / icon assets referenced by emails, PDFs and the
 * product icon catalog. Defaults to the legacy bucket (object download tokens are
 * copied with the objects, so only the bucket segment of the URL changes).
 */
export function resolveAssetsBucket(env: Env = process.env): string {
  return clean(env.SMARTREFILL_ASSETS_BUCKET) || LEGACY_STORAGE_BUCKET;
}

/** Firebase download URL for a static asset object in the assets bucket. */
export function storageAssetUrl(
  objectPath: string,
  token: string,
  env: Env = process.env,
): string {
  return (
    `https://firebasestorage.googleapis.com/v0/b/${resolveAssetsBucket(env)}/o/` +
    `${encodeURIComponent(objectPath)}?alt=media&token=${token}`
  );
}

/** Public HTTPS URL of a Gen2 API function in this project. */
export function cloudFunctionUrl(
  functionName: string,
  env: Env = process.env,
): string {
  return `https://${FUNCTIONS_REGION}-${resolveProjectId(env)}.cloudfunctions.net/${functionName}`;
}

export function resolveProdApiUrl(env: Env = process.env): string {
  return stripSlash(clean(env.SMARTREFILL_API_URL) || cloudFunctionUrl(PROD_API_FUNCTION, env));
}

export function resolveDevApiUrl(env: Env = process.env): string {
  return stripSlash(clean(env.SMARTREFILL_API_URL_DEV) || cloudFunctionUrl(DEV_API_FUNCTION, env));
}

/** App Hosting default host: `<backend>--<project>.<region>.hosted.app`. */
function hostedAppOrigin(backendId: string, env: Env): string {
  return `https://${backendId}--${resolveProjectId(env)}.${FUNCTIONS_REGION}.hosted.app`;
}

/** Hosted Dev in-app origin (deep links from *Dev functions). */
export function resolveDevInAppOrigin(env: Env = process.env): string {
  return stripSlash(clean(env.SMARTREFILL_DEV_APP_ORIGIN) || hostedAppOrigin("dev-smartrefill", env));
}

/** Hosted Dev marketing origin. */
export function resolveDevMarketingOrigin(env: Env = process.env): string {
  return stripSlash(
    clean(env.SMARTREFILL_DEV_MARKETING_ORIGIN) || hostedAppOrigin("dev-smartrefill-landing", env),
  );
}

/** Production in-app origin for server-built links (invites, emails, receipts). */
export function resolveProdAppOrigin(env: Env = process.env): string {
  return stripSlash(clean(env.SMARTREFILL_PUBLIC_APP_ORIGIN) || DEFAULT_PUBLIC_APP_ORIGIN);
}

function isEmulator(env: Env): boolean {
  return env.FUNCTIONS_EMULATOR === "true" || env.FUNCTIONS_EMULATOR === "1";
}

function isDeployed(env: Env): boolean {
  if (isEmulator(env) || env.NODE_ENV === "test") return false;
  return !!(clean(env.K_SERVICE) || clean(env.FUNCTION_TARGET));
}

/**
 * Firestore database id for a tier.
 * - prod: `SMARTREFILL_FIRESTORE_DB` (legacy default `riverdb`)
 * - dev:  `SMARTREFILL_FIRESTORE_DB_DEV` (legacy default `riverdb-dev`); the prod variable
 *   is ignored so a local `.env` can't bleed a prod id into *Dev functions.
 * On a non-legacy project there is no default: the id must be set explicitly.
 * Deployed runtimes throw when the id doesn't belong to the tier.
 */
export function resolveTierDatabaseId(
  tier: SmartrefillTier,
  env: Env = process.env,
): string {
  const explicit = tier === "dev" ?
    clean(env.SMARTREFILL_FIRESTORE_DB_DEV) :
    clean(env.SMARTREFILL_FIRESTORE_DB);
  const project = resolveProjectId(env);
  let id = explicit;
  if (!id) {
    if (project !== LEGACY_PROJECT_ID && isDeployed(env)) {
      throw new Error(
        `[SmartRefill] ${tier === "dev" ? "SMARTREFILL_FIRESTORE_DB_DEV" : "SMARTREFILL_FIRESTORE_DB"} ` +
          `is not set for project ${project}. Refusing to fall back to a default database.`,
      );
    }
    id = tier === "dev" ? LEGACY_DEV_DB : LEGACY_PROD_DB;
  }
  if (isDeployed(env) && !TIER_DATABASES[tier].includes(id)) {
    throw new Error(
      `[SmartRefill] ${tier} tier must use one of ${TIER_DATABASES[tier].join(", ")}, ` +
        `but the configured Firestore database is ${id}.`,
    );
  }
  return id;
}

/**
 * Deploy-time Firestore database for the prod `onSubscriptionUpdated` trigger.
 * The legacy deploy never set one, so it listens to `(default)` (where no subscriptions
 * live — the trigger never fires). The standalone project sets `smartrefilldb`.
 * The default keeps the legacy deployment unchanged; set SMARTREFILL_TRIGGER_DB=riverdb to
 * fix it there too (changes prod behaviour: the trigger starts firing on riverdb, and the
 * existing function may have to be deleted/recreated because its event filter changes).
 * Distinct name from SMARTREFILL_FIRESTORE_DB so a local dev `.env` can't retarget it.
 */
export const PROD_TRIGGER_DATABASE = defineString("SMARTREFILL_TRIGGER_DB", {
  default: "(default)",
  description: "Firestore database id the prod Firestore triggers listen to",
});

/** Deploy-time Firestore database for *Dev Firestore triggers. */
export const DEV_TRIGGER_DATABASE = defineString("SMARTREFILL_TRIGGER_DB_DEV", {
  default: LEGACY_DEV_DB,
  description: "Firestore database id the *Dev Firestore triggers listen to",
});

/**
 * Rehearsal / pre-cutover safety switch (`SMARTREFILL_REHEARSAL=true`): the project holds a
 * copy of real customer data, so outbound email is redirected to the support sink and push
 * sends are skipped. Remove at cutover.
 */
export function isRehearsalMode(env: Env = process.env): boolean {
  const raw = String(env.SMARTREFILL_REHEARSAL || "").trim().toLowerCase();
  return raw === "true" || raw === "1" || raw === "yes";
}
