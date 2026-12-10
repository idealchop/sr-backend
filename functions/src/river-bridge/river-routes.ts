/**
 * River Partner API v1 for Smart Refill (contract: River-Mobile-App docs/partner-api/openapi.yaml),
 * mounted at `/river/v1`. Every endpoint except /health requires the bridge-kit two-factor
 * check (river-auth.ts). Disabled -> 404 for everything.
 */
import express, { type NextFunction, type Request, type Response } from "express";
import { rateLimit } from "express-rate-limit";
import { riverIdempotency, type RiverRequest } from "./bridge-kit/express";
import type { OidcVerifier } from "./bridge-kit/verify";
import type { NonceStore } from "./bridge-kit/nonce";
import type { IdempotencyStore } from "./bridge-kit/idempotency";
import { RIVER_API_VERSION, RIVER_APP_ID, RIVER_SCOPES, type RiverRuntimeConfig } from "./river-config";
import {
  bridgeSignedPath, createRiverAuthMiddleware, getRiverAuth, riverRequestId,
} from "./river-auth";
import type { RiverKeyringProvider } from "./river-keyring";
import { RiverHttpError, sendProblem, sendRiverError } from "./river-problem";
import type { RiverAuditSink } from "./river-stores";
import { RiverShopsService, parseListShopsQuery } from "./river-shops-service";
import { RiverOrdersService, parseCreateOrderBody, parsePaymentBody } from "./river-orders-service";
import { logger } from "../services/observability/logging/logger";

export type RiverRouterDeps = {
  config: RiverRuntimeConfig;
  keyrings: RiverKeyringProvider;
  oidc: OidcVerifier;
  nonces: NonceStore;
  idempotency: IdempotencyStore;
  audit: RiverAuditSink;
  shops: RiverShopsService;
  orders: RiverOrdersService;
  now: () => number;
  /** Per-caller rate limits (Bridge plan: 120 reads/min, 30 writes/min). */
  rateLimits?: { readsPerMinute: number; writesPerMinute: number } | false;
};

type AsyncHandler = (req: Request, res: Response) => Promise<unknown>;

function wrap(fn: AsyncHandler) {
  return async (req: Request, res: Response) => {
    try {
      await fn(req, res);
    } catch (e) {
      if (e instanceof RiverHttpError) {
        res.locals.riverReason = e.code;
        return sendRiverError(res, e);
      }
      res.locals.riverReason = "internal_error";
      logger.error("river_bridge_handler_failed", {
        requestId: res.locals.riverRequestId,
        path: req.path,
        error: e instanceof Error ? e.message : "error",
      });
      return sendProblem(res, 500, "internal_error", "Internal Server Error");
    }
  };
}

function parseJsonBody(req: Request, res: Response): unknown {
  const auth = getRiverAuth(res);
  if (auth.rawBody.length === 0) return {};
  const ct = String(req.get("content-type") || "").split(";")[0].trim().toLowerCase();
  if (ct !== "application/json") {
    throw new RiverHttpError(415, "unsupported_media_type", "Unsupported Media Type");
  }
  try {
    return JSON.parse(auth.rawBody.toString("utf8"));
  } catch {
    throw new RiverHttpError(400, "invalid_request", "Bad Request", "body is not valid JSON");
  }
}

/** Idempotency scope: verified caller + method + signed path (keys are not global). */
export function idempotencyScope(req: Request): string {
  const caller = (req as RiverRequest).river?.caller ?? "unknown";
  return `${caller}\n${req.method.toUpperCase()}\n${bridgeSignedPath(req.originalUrl)}`;
}

export function createRiverBridgeRouter(deps: RiverRouterDeps): express.Router {
  const router = express.Router(); // eslint-disable-line new-cap

  router.use((req: Request, res: Response, next: NextFunction) => {
    riverRequestId(res);
    res.setHeader("Cache-Control", "no-store");
    if (!deps.config.enabled) {
      return res.status(404).type("text/plain").send("Not Found");
    }
    return next();
  });

  // Exact bytes for the signature; 16 KB cap. On Cloud Functions the framework already parsed
  // the body and kept req.rawBody (express.raw then no-ops). bridge-kit reads req.rawBody.
  router.use(express.raw({ type: () => true, limit: "16kb" }));
  router.use((req: Request, _res: Response, next: NextFunction) => {
    const r = req as RiverRequest;
    if (!Buffer.isBuffer(r.rawBody) && Buffer.isBuffer(req.body)) r.rawBody = req.body;
    next();
  });

  router.get("/health", (_req, res) => {
    res.json({
      status: "ok",
      apiVersion: RIVER_API_VERSION,
      app: RIVER_APP_ID,
      env: deps.config.env,
      database: deps.config.databaseId,
      time: new Date(deps.now()).toISOString(),
    });
  });

  const requireAuth = createRiverAuthMiddleware(deps);
  const idem = riverIdempotency(deps.idempotency, idempotencyScope);

  const limiterFor = (limit: number) =>
    deps.rateLimits === false ?
      (_req: Request, _res: Response, next: NextFunction) => next() :
      rateLimit({
        windowMs: 60 * 1000,
        limit,
        standardHeaders: "draft-7",
        legacyHeaders: false,
        keyGenerator: (_req, res) => `river:${(res.locals.riverAuth?.callerEmail as string) || "?"}`,
        handler: (_req, res) => {
          res.locals.riverReason = "rate_limited";
          sendProblem(res, 429, "rate_limited", "Too Many Requests");
        },
      });
  const reads = limiterFor(deps.rateLimits ? deps.rateLimits.readsPerMinute : 120);
  const writes = limiterFor(deps.rateLimits ? deps.rateLimits.writesPerMinute : 30);

  const caller = (res: Response) => {
    const a = getRiverAuth(res);
    return { callerEmail: a.callerEmail, keyId: a.keyId };
  };

  router.get("/shops", requireAuth(RIVER_SCOPES.shopsRead), reads, wrap(async (req, res) => {
    const q = parseListShopsQuery(req.query as Record<string, unknown>);
    res.json(await deps.shops.listShops(q));
  }));

  router.get("/shops/:shopId", requireAuth(RIVER_SCOPES.shopsRead), reads,
    wrap(async (req, res) => {
      res.json({ shop: await deps.shops.getShop(req.params.shopId) });
    }));

  router.get("/shops/:shopId/catalog", requireAuth(RIVER_SCOPES.shopsRead), reads,
    wrap(async (req, res) => {
      res.json(await deps.shops.getCatalog(req.params.shopId));
    }));

  router.get("/shops/:shopId/availability", requireAuth(RIVER_SCOPES.shopsRead), reads,
    wrap(async (req, res) => {
      res.json(await deps.shops.getAvailability(req.params.shopId, req.query.date));
    }));

  router.post("/orders", requireAuth(RIVER_SCOPES.ordersWrite), writes, idem,
    wrap(async (req, res) => {
      const input = parseCreateOrderBody(parseJsonBody(req, res), deps.now());
      const out = await deps.orders.createOrder(caller(res), input);
      res.locals.riverOrderId = out.orderId;
      res.status(201).json(out);
    }));

  router.get("/orders/:orderId", requireAuth(RIVER_SCOPES.ordersRead), reads,
    wrap(async (req, res) => {
      res.locals.riverOrderId = req.params.orderId;
      res.json(await deps.orders.getOrder(caller(res), req.params.orderId));
    }));

  router.post("/orders/:orderId/cancel", requireAuth(RIVER_SCOPES.ordersWrite), writes, idem,
    wrap(async (req, res) => {
      const body = parseJsonBody(req, res) as Record<string, unknown>;
      res.locals.riverOrderId = req.params.orderId;
      res.json(await deps.orders.cancelOrder(caller(res), req.params.orderId, body?.reason));
    }));

  // Bridge -> Smart Refill: PayMongo confirmed the money (online payment from River Mobile).
  router.post("/orders/:orderId/payment", requireAuth(RIVER_SCOPES.ordersWrite), writes, idem,
    wrap(async (req, res) => {
      const input = parsePaymentBody(parseJsonBody(req, res));
      res.locals.riverOrderId = req.params.orderId;
      res.json(await deps.orders.recordPayment(caller(res), req.params.orderId, input));
    }));

  // Smart Refill is delivery-only: no QR check-in and no memberships (openapi shapes kept).
  router.post("/orders/:orderId/check-in", requireAuth(RIVER_SCOPES.ordersWrite), writes, idem,
    wrap(async () => {
      throw new RiverHttpError(409, "check_in_not_supported", "Conflict",
        "Smart Refill delivery orders have no check-in");
    }));

  router.get("/customers/:ref/memberships", requireAuth(RIVER_SCOPES.ordersRead), reads,
    (_req, res) => {
      res.json({ memberships: [] });
    });

  router.use((_req: Request, res: Response) => sendProblem(res, 404, "not_found", "Not Found"));
  router.use((err: { type?: string; status?: number }, _req: Request, res: Response,
    _next: NextFunction) => {
    if (err?.type === "entity.too.large" || err?.status === 413) {
      return sendProblem(res, 413, "payload_too_large");
    }
    return sendProblem(res, 400, "invalid_request");
  });

  return router;
}
