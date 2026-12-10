import * as admin from "firebase-admin";
import { isSmartrefillDeployedDevTier } from "./dev-tier";

/**
 * The existing Storage bucket (shared with the Dev app config in apphosting.yaml),
 * used by the Dev tier only.
 */
const DEV_STORAGE_BUCKET = "smartrefill-singapore";

const SMARTREFILL_PROJECT_ID =
  process.env.SMARTREFILL_FIREBASE_PROJECT_ID || "aquaflow-management-suite";

export type FirebaseAdminCredentialMode =
  | "emulator"
  | "smartrefill-service-account"
  | "application-default";

export interface FirebaseAdminInitMeta {
  projectId: string;
  credentialMode: FirebaseAdminCredentialMode;
  options: admin.AppOptions;
}

function normalizePrivateKey(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  return raw.replace(/\\n/g, "\n");
}

export function resolveFirebaseAdminCredentialMode(
  env: NodeJS.ProcessEnv = process.env,
): FirebaseAdminCredentialMode {
  if (env.FUNCTIONS_EMULATOR) return "emulator";
  if (env.SMARTREFILL_FIREBASE_CLIENT_EMAIL && env.SMARTREFILL_FIREBASE_PRIVATE_KEY) {
    return "smartrefill-service-account";
  }
  return "application-default";
}

/**
 * SmartRefill V3 must verify ID tokens from `aquaflow-management-suite` (client SDK).
 * Local `serve:local` must use SMARTREFILL_* service account env vars — not WFDC ADC.
 * @return {FirebaseAdminInitMeta} Firebase Admin initialization metadata and app options.
 */
export function buildFirebaseAdminInit(): FirebaseAdminInitMeta {
  // Deployed *Dev functions have no SMARTREFILL_FIREBASE_STORAGE_BUCKET; without a bucket every
  // /files/upload 500s ("Bucket name not specified or invalid").
  // Dev only: Prod config is unchanged.
  const storageBucket =
    process.env.SMARTREFILL_FIREBASE_STORAGE_BUCKET?.trim() ||
    (isSmartrefillDeployedDevTier() ? DEV_STORAGE_BUCKET : undefined);
  const credentialMode = resolveFirebaseAdminCredentialMode();

  if (credentialMode === "emulator") {
    return {
      projectId: SMARTREFILL_PROJECT_ID,
      credentialMode,
      options: {
        projectId: SMARTREFILL_PROJECT_ID,
        storageBucket: storageBucket || `${SMARTREFILL_PROJECT_ID}.appspot.com`,
      },
    };
  }

  const clientEmail = process.env.SMARTREFILL_FIREBASE_CLIENT_EMAIL;
  const privateKey = normalizePrivateKey(process.env.SMARTREFILL_FIREBASE_PRIVATE_KEY);

  if (credentialMode === "smartrefill-service-account" && clientEmail && privateKey) {
    return {
      projectId: SMARTREFILL_PROJECT_ID,
      credentialMode,
      options: {
        projectId: SMARTREFILL_PROJECT_ID,
        ...(storageBucket ? { storageBucket } : {}),
        credential: admin.credential.cert({
          projectId: SMARTREFILL_PROJECT_ID,
          clientEmail,
          privateKey,
        }),
      },
    };
  }

  return {
    projectId: SMARTREFILL_PROJECT_ID,
    credentialMode,
    options: {
      projectId: SMARTREFILL_PROJECT_ID,
      ...(storageBucket ? { storageBucket } : {}),
      // Gen2 ADC: help mint custom tokens via IAM signBlob when email is known.
      ...(process.env.SMARTREFILL_FIREBASE_CLIENT_EMAIL ?
        { serviceAccountId: process.env.SMARTREFILL_FIREBASE_CLIENT_EMAIL } :
        {}),
    },
  };
}
