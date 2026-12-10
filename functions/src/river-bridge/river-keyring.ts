/**
 * Request- and webhook-direction keyrings for the River Bridge.
 *
 * Both live in Secret Manager as JSON (never in git, env files or logs):
 *
 *   bridge-to-smart_refill-<env>  (request direction, Bridge -> Smart Refill)
 *   {
 *     "allowedCallers": ["<Bridge service account email, after the Bridge dev deploy>"],
 *     "audience": "<DEV_API_URL>/river/v1",
 *       (DEV_API_URL = https://asia-southeast1-aquaflow-management-suite.cloudfunctions.net/
 *        smartrefillV3ApiDev)
 *     "keys": [
 *       { "keyId": "bridge-to-smart_refill-dev-v1", "secret": "<>=32 chars>", "status": "active",
 *         "scopes": ["shops:read", "orders:read", "orders:write"] }
 *     ]
 *   }
 *   `audience` must equal the Bridge registry's RIVER_APP_SMART_REFILL_AUDIENCE
 *   (default there: `${RIVER_APP_SMART_REFILL_BASE_URL}/v1`).
 *
 *   smart_refill-to-bridge-<env>  (webhook direction, Smart Refill -> Bridge)
 *   {
 *     "url": "https://asia-southeast1-rivermobile-ph.cloudfunctions.net/bridge/hooks/smart_refill",
 *     "audience": "<same URL; Bridge registry webhookAudience>",
 *     "signingKeyId": "smart_refill-to-bridge-dev-v1",
 *     "keys": [
 *       { "keyId": "smart_refill-to-bridge-dev-v1", "secret": "<>=32 chars>", "status": "active" }
 *     ]
 *   }
 *
 * Rules enforced here: at most 2 active versions per direction, key ids carry the env
 * (dev keys never validate on prod), request and webhook secrets must differ, HTTPS only.
 */
import type { RiverEnv, RiverRuntimeConfig } from "./river-config";
import { RIVER_LIMITS } from "./river-config";

export type RiverRequestKey = {
  keyId: string;
  /** Never log. */
  secret: string;
  active: boolean;
  scopes: ReadonlySet<string>;
};

export type RiverRequestKeyring = {
  allowedCallers: string[];
  audience: string;
  keys: ReadonlyMap<string, RiverRequestKey>;
};

export type RiverWebhookKeyring = {
  url: string;
  audience: string;
  signingKeyId: string;
  /** Never log. */
  signingSecret: string;
};

export class RiverConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RiverConfigError";
  }
}

// Bridge registry key ids: `bridge-to-${id}-${stage}-vN` / `${id}-to-bridge-${stage}-vN`.
const REQUEST_KEY_ID = /^bridge-to-smart_refill-(dev|prod)-v(\d{1,4})$/;
const WEBHOOK_KEY_ID = /^smart_refill-to-bridge-(dev|prod)-v(\d{1,4})$/;
const MIN_SECRET_CHARS = 32;

function asObject(raw: unknown, what: string): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new RiverConfigError(`${what} must be a JSON object`);
  }
  return raw as Record<string, unknown>;
}

function parseJson(text: string, what: string): Record<string, unknown> {
  try {
    return asObject(JSON.parse(text), what);
  } catch (e) {
    if (e instanceof RiverConfigError) throw e;
    throw new RiverConfigError(`${what} is not valid JSON`);
  }
}

function httpsUrl(v: unknown, what: string): string {
  if (typeof v !== "string") throw new RiverConfigError(`${what} missing`);
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    throw new RiverConfigError(`${what} invalid`);
  }
  if (u.protocol !== "https:") throw new RiverConfigError(`${what} must be https`);
  return v;
}

export function parseRequestKeyring(text: string, env: RiverEnv): RiverRequestKeyring {
  const o = parseJson(text, "request keyring");
  const callers = Array.isArray(o.allowedCallers) ? o.allowedCallers : [];
  const allowedCallers = Array.from(new Set(
    callers
      .filter((c): c is string => typeof c === "string" && c.includes("@"))
      .map((c) => c.trim()),
  ));
  if (allowedCallers.length === 0) {
    throw new RiverConfigError("request keyring has no allowedCallers");
  }
  const audience = httpsUrl(o.audience, "audience");

  const keys = new Map<string, RiverRequestKey>();
  let active = 0;
  for (const raw of Array.isArray(o.keys) ? o.keys : []) {
    const k = asObject(raw, "key");
    const keyId = String(k.keyId ?? "");
    const m = REQUEST_KEY_ID.exec(keyId);
    if (!m) throw new RiverConfigError("request key id malformed");
    if (m[1] !== env) throw new RiverConfigError("request key id env mismatch");
    const secret = String(k.secret ?? "");
    if (secret.length < MIN_SECRET_CHARS) throw new RiverConfigError("request secret too short");
    const isActive = k.status === "active";
    if (isActive) active++;
    const scopes = new Set(
      (Array.isArray(k.scopes) ? k.scopes : []).filter((s): s is string => typeof s === "string"),
    );
    if (keys.has(keyId)) throw new RiverConfigError("duplicate request key id");
    keys.set(keyId, { keyId, secret, active: isActive, scopes });
  }
  if (active === 0) throw new RiverConfigError("request keyring has no active key");
  if (active > RIVER_LIMITS.maxActiveSecretVersions) {
    throw new RiverConfigError("request keyring has more than 2 active keys");
  }
  return { allowedCallers, audience, keys };
}

export function parseWebhookKeyring(text: string, env: RiverEnv): RiverWebhookKeyring {
  const o = parseJson(text, "webhook keyring");
  const url = httpsUrl(o.url, "webhook url");
  const audience = httpsUrl(o.audience ?? o.url, "webhook audience");
  const signingKeyId = String(o.signingKeyId ?? "");
  let signingSecret: string | null = null;
  let active = 0;
  for (const raw of Array.isArray(o.keys) ? o.keys : []) {
    const k = asObject(raw, "key");
    const keyId = String(k.keyId ?? "");
    const m = WEBHOOK_KEY_ID.exec(keyId);
    if (!m) throw new RiverConfigError("webhook key id malformed");
    if (m[1] !== env) throw new RiverConfigError("webhook key id env mismatch");
    const secret = String(k.secret ?? "");
    if (secret.length < MIN_SECRET_CHARS) throw new RiverConfigError("webhook secret too short");
    if (k.status === "active") {
      active++;
      if (keyId === signingKeyId) signingSecret = secret;
    }
  }
  if (active > RIVER_LIMITS.maxActiveSecretVersions) {
    throw new RiverConfigError("webhook keyring has more than 2 active keys");
  }
  if (!signingSecret) throw new RiverConfigError("webhook signingKeyId is not an active key");
  return { url, audience, signingKeyId, signingSecret };
}

/** Request and webhook directions must never share a secret value. */
export function assertDistinctDirections(
  request: RiverRequestKeyring,
  webhook: RiverWebhookKeyring,
): void {
  for (const k of request.keys.values()) {
    if (k.secret === webhook.signingSecret) {
      throw new RiverConfigError("request and webhook secrets must differ");
    }
  }
}

export interface RiverKeyringProvider {
  getRequestKeyring(): Promise<RiverRequestKeyring>;
  getWebhookKeyring(): Promise<RiverWebhookKeyring>;
}

export type SecretReader = (secretId: string) => Promise<string>;

/** Reads `projects/<p>/secrets/<id>/versions/latest` with the runtime service account. */
export function createSecretManagerReader(projectId: string): SecretReader {
  return async (secretId: string) => {
    // Lazy import keeps cold start light for every non-River route.
    const { google } = await import("googleapis");
    const auth = new google.auth.GoogleAuth({
      scopes: ["https://www.googleapis.com/auth/cloud-platform"],
    });
    const sm = google.secretmanager({ version: "v1", auth });
    const res = await sm.projects.secrets.versions.access({
      name: `projects/${projectId}/secrets/${secretId}/versions/latest`,
    });
    const data = res.data.payload?.data;
    if (!data) throw new RiverConfigError("secret payload empty");
    return Buffer.from(data, "base64").toString("utf8");
  };
}

/**
 * Cached provider (5 min). Emulator/tests may pass keyrings through
 * RIVER_BRIDGE_REQUEST_KEYRING_JSON / RIVER_BRIDGE_WEBHOOK_KEYRING_JSON; deployed
 * functions always read Secret Manager.
 */
export function createCachedKeyringProvider(
  config: RiverRuntimeConfig,
  reader: SecretReader = createSecretManagerReader(config.projectId),
  now: () => number = Date.now,
  ttlMs = 5 * 60 * 1000,
): RiverKeyringProvider {
  let req: { at: number; value: RiverRequestKeyring } | null = null;
  let hook: { at: number; value: RiverWebhookKeyring } | null = null;

  const readText = async (secretId: string, envName: string): Promise<string> => {
    const fromEnv = process.env[envName];
    if (config.emulator && fromEnv) return fromEnv;
    try {
      return await reader(secretId);
    } catch (e) {
      if (e instanceof RiverConfigError) throw e;
      throw new RiverConfigError("secret unavailable");
    }
  };

  const loadWebhook = async (): Promise<RiverWebhookKeyring> => {
    if (hook && now() - hook.at < ttlMs) return hook.value;
    const value = parseWebhookKeyring(
      await readText(config.webhookSecretId, "RIVER_BRIDGE_WEBHOOK_KEYRING_JSON"),
      config.env,
    );
    hook = { at: now(), value };
    return value;
  };

  return {
    async getRequestKeyring() {
      if (req && now() - req.at < ttlMs) return req.value;
      const value = parseRequestKeyring(
        await readText(config.requestSecretId, "RIVER_BRIDGE_REQUEST_KEYRING_JSON"),
        config.env,
      );
      // Separation check whenever the webhook keyring is configured.
      let webhook: RiverWebhookKeyring | null = null;
      try {
        webhook = await loadWebhook();
      } catch {
        webhook = null;
      }
      if (webhook) assertDistinctDirections(value, webhook);
      req = { at: now(), value };
      return value;
    },
    async getWebhookKeyring() {
      const value = await loadWebhook();
      if (req) assertDistinctDirections(req.value, value);
      return value;
    },
  };
}
