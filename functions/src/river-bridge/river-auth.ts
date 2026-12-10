/**
 * River Bridge inbound auth for Smart Refill, built on the official bridge-kit verifier
 * (`./bridge-kit/verify.ts` verifyRequest): TLS -> OIDC -> key id -> timestamp -> nonce ->
 * HMAC (body hash inside) -> scope. 401/403 bodies are the kit's generic problem+json;
 * the reason code only goes to the server-side audit log.
 *
 * Smart Refill-specific bits around the kit:
 * - 16 KB body cap before any crypto (Cloud Functions pre-parses, so we can't rely on
 *   express.json's limit).
 * - Signed path is relative to the partner base, exactly as the Bridge signs it:
 *   the Bridge calls `${RIVER_APP_SMART_REFILL_BASE_URL}/v1/...` and signs `/v1/...`;
 *   this function sees `/river/v1/...`, so the `/river` mount prefix is stripped.
 * - Keys, scopes, allowlist and audience come from Secret Manager (river-keyring.ts).
 * - Dev API-key fallback (kit `allowKeyFallback`) is never enabled on deployed functions.
 */
import type { NextFunction, Request, Response } from "express";
import { randomUUID } from "node:crypto";
import { headerValue, verifyRequest, type OidcVerifier } from "./bridge-kit/verify";
import type { NonceStore } from "./bridge-kit/nonce";
import { sha256Hex } from "./bridge-kit/canonical";
import { RIVER_LIMITS, type RiverRuntimeConfig } from "./river-config";
import { RiverConfigError, type RiverKeyringProvider } from "./river-keyring";
import { sendProblem } from "./river-problem";
import type { RiverAuditSink } from "./river-stores";

export type RiverAuthContext = {
  requestId: string;
  keyId: string;
  callerEmail: string;
  rawBody: Buffer;
  bodySha256Hex: string;
  signedPath: string;
};

export type RiverAuthDeps = {
  config: RiverRuntimeConfig;
  keyrings: RiverKeyringProvider;
  oidc: OidcVerifier;
  nonces: NonceStore;
  audit: RiverAuditSink;
  now: () => number;
};

/** Exact bytes received. Cloud Functions pre-parses and keeps req.rawBody. */
export function rawBodyOf(req: Request): Buffer {
  const r = req as Request & { rawBody?: Buffer };
  if (Buffer.isBuffer(r.rawBody)) return r.rawBody;
  if (Buffer.isBuffer(req.body)) return req.body;
  return Buffer.alloc(0);
}

/** `/river/v1/shops?x=1` -> `/v1/shops?x=1` (the path the Bridge signs). */
export function bridgeSignedPath(originalUrl: string): string {
  const prefix = RIVER_LIMITS.signedPathMountPrefix;
  return originalUrl.startsWith(prefix + "/") ? originalUrl.slice(prefix.length) : originalUrl;
}

export function riverRequestId(res: Response): string {
  if (!res.locals.riverRequestId) {
    res.locals.riverRequestId = randomUUID();
    res.setHeader("X-Request-Id", res.locals.riverRequestId as string);
  }
  return res.locals.riverRequestId as string;
}

export function getRiverAuth(res: Response): RiverAuthContext {
  const ctx = res.locals.riverAuth as RiverAuthContext | undefined;
  if (!ctx) throw new Error("RIVER_AUTH_MISSING");
  return ctx;
}

export function createRiverAuthMiddleware(deps: RiverAuthDeps) {
  return function requireRiverAuth(requiredScope: string) {
    return async (req: Request, res: Response, next: NextFunction) => {
      const requestId = riverRequestId(res);
      const nowMs = deps.now();
      const method = req.method.toUpperCase();
      const path = req.originalUrl;
      const headers = req.headers as Record<string, string | string[] | undefined>;

      const audit = (
        status: number, result: "allowed" | "denied" | "error", reasonCode: string,
        keyId?: string, callerEmail?: string,
      ) => deps.audit.record(
        { requestId, direction: "inbound", method, path, result, status, reasonCode, keyId, callerEmail },
        nowMs,
      );

      try {
        const rawBody = rawBodyOf(req);
        const declared = Number(req.get("content-length") || 0);
        if (rawBody.length > RIVER_LIMITS.maxBodyBytes || declared > RIVER_LIMITS.maxBodyBytes) {
          await audit(413, "denied", "body_too_large");
          return sendProblem(res, 413, "payload_too_large");
        }

        let keyring;
        try {
          keyring = await deps.keyrings.getRequestKeyring();
        } catch (e) {
          await audit(503, "error", e instanceof RiverConfigError ? "config_invalid" : "config_unavailable");
          return sendProblem(res, 503, "unavailable", "Service Unavailable");
        }

        // Only active versions go to the kit (a retired/removed version is just unknown).
        const active = Array.from(keyring.keys.values()).filter((k) => k.active);
        const claimedKeyId = headerValue(headers, "x-river-key-id") ?? "";
        const claimed = active.find((k) => k.keyId === claimedKeyId);
        const signedPath = bridgeSignedPath(path);

        let auditEntry: { reason: string; keyId?: string; caller?: string; status: number } | null =
          null;
        const result = await verifyRequest(
          {
            method,
            pathWithQuery: signedPath,
            headers,
            rawBody,
            secure: req.secure || headerValue(headers, "x-forwarded-proto") === "https",
          },
          {
            audience: keyring.audience,
            secrets: active.map((k) => ({ keyId: k.keyId, secret: k.secret })),
            allowedEmails: keyring.allowedCallers,
            oidc: deps.oidc,
            nonces: deps.nonces,
            allowKeyFallback: false,
            requireHttps: !(deps.config.emulator &&
              process.env.RIVER_BRIDGE_ALLOW_INSECURE_HTTP === "true"),
            grantedScopes: claimed ? Array.from(claimed.scopes) : [],
            requiredScope,
            now: new Date(nowMs),
            onAudit: (e) => {
              auditEntry = { reason: e.reason, keyId: e.keyId, caller: e.caller, status: e.status };
            },
          },
        );

        if (!result.ok) {
          const a = auditEntry as { reason: string; keyId?: string; caller?: string } | null;
          await audit(result.status, "denied", a?.reason ?? "denied",
            a?.keyId?.slice(0, 80), a?.caller);
          return sendProblem(res, result.status, result.code);
        }

        // bridge-kit's riverIdempotency scopes keys via req; expose the verified caller there.
        (req as Request & { river?: unknown }).river = {
          keyId: result.keyId, caller: result.caller, factor: result.factor,
        };
        res.locals.riverAuth = {
          requestId, keyId: result.keyId, callerEmail: result.caller, rawBody,
          bodySha256Hex: sha256Hex(rawBody), signedPath,
        } satisfies RiverAuthContext;

        res.on("finish", () => {
          void deps.audit.record(
            {
              requestId, direction: "inbound", method, path, keyId: result.keyId,
              callerEmail: result.caller,
              result: res.statusCode >= 500 ? "error" : "allowed",
              status: res.statusCode,
              reasonCode: (res.locals.riverReason as string | undefined) || "ok",
              orderId: res.locals.riverOrderId as string | undefined,
            },
            deps.now(),
          );
        });
        return next();
      } catch {
        await audit(503, "error", "auth_internal_error").catch(() => undefined);
        return sendProblem(res, 503, "unavailable", "Service Unavailable");
      }
    };
  };
}
