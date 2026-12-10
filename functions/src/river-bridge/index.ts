/**
 * Production wiring for the River Partner API v1 router and webhook emitter.
 * Everything is lazily constructed so non-River routes pay nothing at cold start.
 */
import type { NextFunction, Request, Response } from "express";
import type { Firestore } from "firebase-admin/firestore";
import { resolveRiverRuntimeConfig, isRiverWebhookEmitEnabled } from "./river-config";
import { createCachedKeyringProvider } from "./river-keyring";
import { googleOidcVerifier } from "./bridge-kit/googleOidc";
import {
  createFirestoreAuditSink,
  createFirestoreIdempotencyStore,
  createFirestoreNonceStore,
} from "./river-stores";
import { RiverShopsService } from "./river-shops-service";
import { RiverOrdersService } from "./river-orders-service";
import { createRiverBridgeRouter } from "./river-routes";
import { emitRiverStatusChange } from "./river-webhooks";
import {
  runRiverSubmissionWritten,
  runRiverTransactionWritten,
  type WrittenEvent,
} from "./river-triggers";

type Handler = (req: Request, res: Response, next: NextFunction) => void;

let router: Handler | null = null;
let keyrings: ReturnType<typeof createCachedKeyringProvider> | null = null;

async function loadDb(): Promise<Firestore> {
  const { db } = await import("../config/firebase-admin");
  return db;
}

function sharedKeyrings() {
  if (!keyrings) keyrings = createCachedKeyringProvider(resolveRiverRuntimeConfig());
  return keyrings;
}

async function buildRouter(): Promise<Handler> {
  const config = resolveRiverRuntimeConfig();
  const db = await loadDb();
  const { RawSubmissionService } = await import("../services/portal/raw-submission-service");
  const { TransactionService } = await import("../services/transactions/transaction-service");
  const now = Date.now;
  const shops = new RiverShopsService(db);
  const orders = new RiverOrdersService({
    db,
    env: config.env,
    shops,
    now,
    createPendingSubmission: (shopId, customerId, payload, extraMetadata) =>
      RawSubmissionService.createPending(shopId, customerId, "PLACE_ORDER", payload, {
        legalAgreed: true,
        userAgent: "RiverBridge/1 (river_mobile)",
        extraMetadata,
      }),
    cancelAcceptedTransaction: async (shopId, txId, note) => {
      const current = await TransactionService.getTransaction(shopId, txId);
      const prior = String((current as { notes?: string } | null)?.notes || "").trim();
      await TransactionService.updateTransaction(
        shopId,
        txId,
        { deliveryStatus: "cancelled", notes: prior ? `${prior} · ${note}` : note },
        "river_mobile_bridge",
        "River Mobile",
      );
    },
    recordTransactionPayment: async (shopId, txId, payment) => {
      const current = await TransactionService.getTransaction(shopId, txId);
      if (!current) throw new Error("TRANSACTION_NOT_FOUND");
      const existing = Array.isArray(current.payments) ? current.payments : [];
      if (existing.some((row) => row.id === payment.paymentId)) return "already_settled";
      const total = Number(current.totalAmount) || 0;
      const paid = Number(current.amountPaid) || 0;
      const owed = Math.max(0, total - paid);
      const amount = Math.min(payment.amountPesos, owed);
      if (amount <= 0) return "already_settled";
      await TransactionService.updateTransaction(
        shopId,
        txId,
        {
          paymentMethod: payment.method,
          payments: [
            ...existing,
            {
              id: payment.paymentId,
              amount,
              date: new Date(),
              method: payment.method,
              notes: payment.note,
              confirmedByRider: false,
            },
          ],
        },
        "river_mobile_bridge",
        "River Mobile",
      );
      return "applied";
    },
  });
  return createRiverBridgeRouter({
    config,
    keyrings: sharedKeyrings(),
    oidc: googleOidcVerifier(),
    nonces: createFirestoreNonceStore(db),
    idempotency: createFirestoreIdempotencyStore(db),
    audit: createFirestoreAuditSink(db),
    shops,
    orders,
    now,
  }) as unknown as Handler;
}

let building: Promise<Handler> | null = null;

/** Express middleware for `app.use("/river/v1", riverBridgeHandler)`. */
export function riverBridgeHandler(req: Request, res: Response, next: NextFunction): void {
  if (!resolveRiverRuntimeConfig().enabled) {
    res.status(404).type("text/plain").send("Not Found");
    return;
  }
  if (router) {
    router(req, res, next);
    return;
  }
  if (!building) building = buildRouter();
  building
    .then((r) => {
      router = r;
      r(req, res, next);
    })
    .catch(next);
}

async function emitter() {
  const config = resolveRiverRuntimeConfig();
  if (!isRiverWebhookEmitEnabled(config)) return null;
  const db = await loadDb();
  const audit = createFirestoreAuditSink(db);
  return (change: Parameters<typeof emitRiverStatusChange>[1]) =>
    emitRiverStatusChange({ db, env: config.env, keyrings: sharedKeyrings(), audit }, change);
}

export async function onRiverSubmissionWritten(event: WrittenEvent): Promise<void> {
  const after = event.data?.after?.data();
  if ((after?.metadata as Record<string, unknown> | undefined)?.sourceChannel !== "river_mobile") {
    return;
  }
  const emit = await emitter();
  if (!emit) return;
  await runRiverSubmissionWritten(event, emit);
}

export async function onRiverTransactionWritten(event: WrittenEvent): Promise<void> {
  if (event.data?.after?.data()?.source !== "river_mobile") return;
  const emit = await emitter();
  if (!emit) return;
  await runRiverTransactionWritten(event, emit);
}
