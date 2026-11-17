import { onRequest } from "firebase-functions/v2/https";
import { resolveApiSecretNames } from "../config/api-secrets";
import { api } from "../index-api";

/**
 * Dev HTTP gateway — same Express app as Prod.
 * Uses riverdb-dev via function-name Dev-tier detection (see config/dev-tier.ts).
 * Does not replace smartrefillV3Api.
 */
export const smartrefillV3ApiDev = onRequest(
  {
    region: "asia-southeast1",
    cors: true,
    memory: "1GiB",
    timeoutSeconds: 120,
    secrets: resolveApiSecretNames(),
  },
  api,
);
