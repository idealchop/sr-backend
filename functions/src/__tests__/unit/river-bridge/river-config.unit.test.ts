import { beforeEach, describe, expect, it, vi } from "vitest";

const tier = vi.hoisted(() => ({ db: "riverdb-dev", dev: false }));
vi.mock("../../../config/dev-tier", () => ({
  resolveFirestoreDatabaseId: () => tier.db,
  isSmartrefillDeployedDevTier: () => tier.dev,
}));

import { resolveRiverRuntimeConfig } from "../../../river-bridge/river-config";

const run = (db: string, env: Record<string, string>, dev = false) => {
  tier.db = db;
  tier.dev = dev;
  return resolveRiverRuntimeConfig(env as NodeJS.ProcessEnv);
};

describe("resolveRiverRuntimeConfig gating", () => {
  beforeEach(() => {
    tier.db = "riverdb-dev";
    tier.dev = false;
  });

  it("keeps the aquaflow riverdb-dev path enabled with dev secret ids", () => {
    const c = run("riverdb-dev", { GCLOUD_PROJECT: "aquaflow-management-suite" }, true);
    expect(c).toMatchObject({
      enabled: true,
      env: "dev",
      requestSecretId: "bridge-to-smart_refill-dev",
      webhookSecretId: "smart_refill-to-bridge-dev",
    });
  });

  it("enables smartrefilldb on smartrefill-app only when RIVER_BRIDGE_PROD_ENABLED is set", () => {
    expect(run("smartrefilldb", { GCLOUD_PROJECT: "smartrefill-app" }).enabled).toBe(false);
    const c = run("smartrefilldb", {
      GCLOUD_PROJECT: "smartrefill-app",
      RIVER_BRIDGE_PROD_ENABLED: "true",
    });
    expect(c).toMatchObject({
      enabled: true,
      env: "prod",
      projectId: "smartrefill-app",
      requestSecretId: "bridge-to-smart_refill-prod",
      webhookSecretId: "smart_refill-to-bridge-prod",
    });
  });

  it("refuses smartrefilldb outside smartrefill-app and riverdb outside aquaflow", () => {
    expect(
      run("smartrefilldb", {
        GCLOUD_PROJECT: "aquaflow-management-suite",
        RIVER_BRIDGE_PROD_ENABLED: "true",
      }).enabled,
    ).toBe(false);
    expect(
      run("riverdb", { GCLOUD_PROJECT: "smartrefill-app", RIVER_BRIDGE_PROD_ENABLED: "true" })
        .enabled,
    ).toBe(false);
    expect(
      run("riverdb", {
        GCLOUD_PROJECT: "aquaflow-management-suite",
        RIVER_BRIDGE_PROD_ENABLED: "true",
      }).enabled,
    ).toBe(true);
  });

  it("never enables smartrefilldb-dev (dev env) and honours the kill switch", () => {
    const d = run(
      "smartrefilldb-dev",
      { GCLOUD_PROJECT: "smartrefill-app", RIVER_BRIDGE_PROD_ENABLED: "true" },
      true,
    );
    expect(d).toMatchObject({ enabled: false, env: "dev" });
    expect(
      run("smartrefilldb", {
        GCLOUD_PROJECT: "smartrefill-app",
        RIVER_BRIDGE_PROD_ENABLED: "true",
        RIVER_BRIDGE_ENABLED: "false",
      }).enabled,
    ).toBe(false);
  });
});
