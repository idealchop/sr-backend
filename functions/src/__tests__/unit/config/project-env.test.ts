import { describe, expect, it } from "vitest";
import {
  cloudFunctionUrl,
  resolveDevApiUrl,
  resolveDevInAppOrigin,
  resolveProdApiUrl,
  resolveProdAppOrigin,
  resolveProjectId,
  resolveStorageBucket,
  resolveTierDatabaseId,
  storageAssetUrl,
} from "../../../config/project-env";
import { resolveApiSecretNames } from "../../../config/api-secrets";

const deployed = { K_SERVICE: "smartrefillv3api", FUNCTION_TARGET: "smartrefillV3Api", NODE_ENV: "production" };

describe("project-env (legacy defaults unchanged)", () => {
  it("defaults to aquaflow-management-suite, riverdb(-dev), smartrefill-singapore", () => {
    const env = { NODE_ENV: "test" };
    expect(resolveProjectId(env)).toBe("aquaflow-management-suite");
    expect(resolveTierDatabaseId("prod", env)).toBe("riverdb");
    expect(resolveTierDatabaseId("dev", env)).toBe("riverdb-dev");
    expect(resolveStorageBucket(env)).toBe("smartrefill-singapore");
    expect(resolveProdApiUrl(env)).toBe(
      "https://asia-southeast1-aquaflow-management-suite.cloudfunctions.net/smartrefillV3Api",
    );
    expect(resolveDevApiUrl(env)).toBe(
      "https://asia-southeast1-aquaflow-management-suite.cloudfunctions.net/smartrefillV3ApiDev",
    );
    expect(resolveDevInAppOrigin(env)).toBe(
      "https://dev-smartrefill--aquaflow-management-suite.asia-southeast1.hosted.app",
    );
    expect(resolveProdAppOrigin(env)).toBe("https://app.smartrefill.io");
    expect(storageAssetUrl("Brand Logo/Asset 22.png", "tok", env)).toBe(
      "https://firebasestorage.googleapis.com/v0/b/smartrefill-singapore/o/Brand%20Logo%2FAsset%2022.png?alt=media&token=tok",
    );
  });

  it("dev tier ignores SMARTREFILL_FIRESTORE_DB bleed-through", () => {
    expect(resolveTierDatabaseId("dev", { SMARTREFILL_FIRESTORE_DB: "riverdb" })).toBe("riverdb-dev");
  });

  it("binds only the legacy secret list unless opted in", () => {
    expect(resolveApiSecretNames({})).not.toContain("SMARTREFILL_FIREBASE_API_KEY");
    expect(resolveApiSecretNames({ SMARTREFILL_BIND_CREDENTIAL_SECRETS: "true" })).toContain(
      "SMARTREFILL_FIREBASE_API_KEY",
    );
  });
});

describe("project-env (smartrefill-app)", () => {
  const env = {
    SMARTREFILL_FIREBASE_PROJECT_ID: "smartrefill-app",
    SMARTREFILL_FIRESTORE_DB: "smartrefilldb",
    SMARTREFILL_FIRESTORE_DB_DEV: "smartrefilldb-dev",
    SMARTREFILL_FIREBASE_STORAGE_BUCKET: "smartrefill-app.firebasestorage.app",
  };

  it("derives URLs and databases from the project", () => {
    expect(cloudFunctionUrl("smartrefillV3Api", env)).toBe(
      "https://asia-southeast1-smartrefill-app.cloudfunctions.net/smartrefillV3Api",
    );
    expect(resolveDevInAppOrigin(env)).toBe(
      "https://dev-smartrefill--smartrefill-app.asia-southeast1.hosted.app",
    );
    expect(resolveTierDatabaseId("prod", { ...env, ...deployed })).toBe("smartrefilldb");
    expect(resolveTierDatabaseId("dev", { ...env, ...deployed })).toBe("smartrefilldb-dev");
  });

  it("refuses a database from the other tier on deployed functions", () => {
    expect(() =>
      resolveTierDatabaseId("prod", { ...env, ...deployed, SMARTREFILL_FIRESTORE_DB: "smartrefilldb-dev" }),
    ).toThrow(/prod tier must use/);
    expect(() =>
      resolveTierDatabaseId("dev", { ...env, ...deployed, SMARTREFILL_FIRESTORE_DB_DEV: "smartrefilldb" }),
    ).toThrow(/dev tier must use/);
  });

  it("refuses to default the database on a non-legacy deployed project", () => {
    expect(() =>
      resolveTierDatabaseId("prod", { SMARTREFILL_FIREBASE_PROJECT_ID: "smartrefill-app", ...deployed }),
    ).toThrow(/not set/);
  });

  it("local runs may use any database but must not crash", () => {
    expect(resolveTierDatabaseId("prod", { ...env, SMARTREFILL_FIRESTORE_DB: "smartrefilldb-dev" })).toBe(
      "smartrefilldb-dev",
    );
  });
});
