/**
 * Secret Manager bindings for the HTTP API functions (prod + Dev).
 *
 * Legacy project: the Firebase web API key and the admin service-account key were
 * deployed as plain env vars. Projects that set `SMARTREFILL_BIND_CREDENTIAL_SECRETS=true`
 * (functions/.env.<projectId>, read by the Firebase CLI at deploy time) bind the web API
 * key from Secret Manager instead and run the Admin SDK on the runtime service account
 * (ADC + IAM signBlob), so no private key is needed at all.
 */
export const API_SECRET_NAMES: readonly string[] = [
  "DOCS_ADMIN_TOKEN",
  "SMARTREFILL_BREVO_API_KEY",
  "GEMINI_API_KEY",
  "SMARTREFILL_GOOGLE_MAPS_SERVER_API_KEY",
  "smartrefill-firebase-google-maps-api-key",
  "META_COMMUNITY_VERIFY_TOKEN",
  "META_COMMUNITY_PAGE_ACCESS_TOKEN",
  "META_COMMUNITY_PAGE_ID",
  "META_COMMUNITY_APP_SECRET",
  "PAYMONGO_SECRET_KEY",
  "PAYMONGO_WEBHOOK_SECRET",
];

/** Credentials that were plain env vars on the legacy project. */
export const CREDENTIAL_SECRET_NAMES: readonly string[] = ["SMARTREFILL_FIREBASE_API_KEY"];

export function shouldBindCredentialSecrets(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = String(env.SMARTREFILL_BIND_CREDENTIAL_SECRETS || "").trim().toLowerCase();
  return raw === "true" || raw === "1" || raw === "yes";
}

export function resolveApiSecretNames(env: NodeJS.ProcessEnv = process.env): string[] {
  return shouldBindCredentialSecrets(env) ?
    [...API_SECRET_NAMES, ...CREDENTIAL_SECRET_NAMES] :
    [...API_SECRET_NAMES];
}
