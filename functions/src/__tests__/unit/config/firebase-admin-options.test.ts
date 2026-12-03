import { afterEach, describe, expect, it } from "vitest";
import { buildFirebaseAdminInit, resolveFirebaseAdminCredentialMode } from "../../../config/firebase-admin-options";

describe("resolveFirebaseAdminCredentialMode", () => {
  const env = { ...process.env };

  afterEach(() => {
    process.env = { ...env };
  });

  it("prefers SmartRefill service account env for local dev (not WFDC ADC)", () => {
    const mode = resolveFirebaseAdminCredentialMode({
      SMARTREFILL_FIREBASE_CLIENT_EMAIL: "firebase-adminsdk@test.iam.gserviceaccount.com",
      SMARTREFILL_FIREBASE_PRIVATE_KEY:
        "-----BEGIN PRIVATE KEY-----\nTEST\n-----END PRIVATE KEY-----",
    });

    expect(mode).toBe("smartrefill-service-account");
  });

  it("uses emulator mode when FUNCTIONS_EMULATOR is set", () => {
    const mode = resolveFirebaseAdminCredentialMode({
      FUNCTIONS_EMULATOR: "true",
      SMARTREFILL_FIREBASE_CLIENT_EMAIL: "firebase-adminsdk@test.iam.gserviceaccount.com",
      SMARTREFILL_FIREBASE_PRIVATE_KEY: "key",
    });

    expect(mode).toBe("emulator");
  });

  it("falls back to application-default when service account env is missing", () => {
    const mode = resolveFirebaseAdminCredentialMode({});

    expect(mode).toBe("application-default");
  });
});

describe("buildFirebaseAdminInit storage bucket", () => {
  const env = { ...process.env };

  afterEach(() => {
    process.env = { ...env };
  });

  it("gives a deployed *Dev function the project's default bucket so uploads work", () => {
    delete process.env.SMARTREFILL_FIREBASE_STORAGE_BUCKET;
    delete process.env.FUNCTIONS_EMULATOR;
    process.env.K_SERVICE = "smartrefillV3ApiDev";
    expect(buildFirebaseAdminInit().options.storageBucket).toBe("aquaflow-management-suite.firebasestorage.app");
  });

  it("leaves Prod alone (no bucket unless the env sets one) and lets the env win on Dev", () => {
    delete process.env.SMARTREFILL_FIREBASE_STORAGE_BUCKET;
    delete process.env.FUNCTIONS_EMULATOR;
    process.env.K_SERVICE = "smartrefillV3Api";
    delete process.env.SMARTREFILL_DEPLOY_TIER;
    expect(buildFirebaseAdminInit().options.storageBucket).toBeUndefined();
    process.env.K_SERVICE = "smartrefillV3ApiDev";
    process.env.SMARTREFILL_FIREBASE_STORAGE_BUCKET = "custom-bucket";
    expect(buildFirebaseAdminInit().options.storageBucket).toBe("custom-bucket");
  });
});
