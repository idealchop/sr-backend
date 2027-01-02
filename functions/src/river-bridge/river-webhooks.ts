/**
 * Signed status webhooks: Smart Refill -> River Bridge `POST {bridge}/hooks/smart_refill`
 * (Bridge registry webhookAudience; openapi `/hooks/{app}`, WebhookEvent). Signed with the
 * official bridge-kit `signRequest`; the signed path starts at `/hooks/` like the Bridge's
 * own `signaturePath()`.
 *
 * Factor 1: OIDC ID token minted by this function's runtime service account,
 * aud = webhook audience.
 * Factor 2: HMAC-SHA256 with the webhook-direction secret (never the request secret).
 * Event id (deterministic per order+status) is the Idempotency-Key, so retries and duplicate
 * triggers dedupe on both sides. Status moves forward only (see isAllowedTransition).
 */
import { createHash } from "node:crypto";
import type { Firestore } from "firebase-admin/firestore";
import { Timestamp } from "firebase-admin/firestore";
import { signRequest } from "./bridge-kit/sign";
import { RIVER_COLLECTIONS, RIVER_LIMITS, type RiverEnv } from "./river-config";
import type { RiverKeyringProvider } from "./river-keyring";
import type { RiverAuditSink } from "./river-stores";
import { isAllowedTransition, riverDeliveryFields, type RiverOrderStatus } from "./river-status";
import type { RiverOrderIndexDoc } from "./river-orders-service";
import { settleRiverOrderWallet } from "./river-wallet-service";
import { logger } from "../services/observability/logging/logger";

export type IdTokenMinter = (audience: string) => Promise<string>;

export function createGoogleIdTokenMinter(): IdTokenMinter {
  return async (audience: string) => {
    const { GoogleAuth } = await import("google-auth-library");
    const client = await new GoogleAuth().getIdTokenClient(audience);
    return client.idTokenProvider.fetchIdToken(audience);
  };
}

export type WebhookHttp = (
  url: string,
  init: { method: "POST"; headers: Record<string, string>; body: string },
) => Promise<{ status: number }>;

const defaultHttp: WebhookHttp = async (url, init) => {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 10_000);
  try {
    const r = await fetch(url, { ...init, signal: ctrl.signal, redirect: "error" });
    return { status: r.status };
  } finally {
    clearTimeout(t);
  }
};

export type RiverWebhookDeps = {
  db: Firestore;
  env: RiverEnv;
  keyrings: RiverKeyringProvider;
  audit: RiverAuditSink;
  mintIdToken?: IdTokenMinter;
  http?: WebhookHttp;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  retryDelaysMs?: number[];
};

/** Path the Bridge verifies: from `/hooks/` on (it strips its function-name prefix). */
export function webhookSignedPath(url: URL): string {
  const p = url.pathname;
  const i = p.indexOf("/hooks/");
  return (i >= 0 ? p.slice(i) : p) + url.search;
}

export function webhookEventId(orderId: string, status: RiverOrderStatus): string {
  return "evt_" + createHash("sha256").update(`${orderId}:${status}`).digest("hex").slice(0, 40);
}

export type StatusChange = {
  orderId: string;
  status: RiverOrderStatus;
  reasonCode?: string;
  transactionId?: string;
  transaction?: Record<string, unknown>;
};

export type EmitResult =
  | { outcome: "skipped"; reason: string }
  | { outcome: "delivered" | "failed" | "rejected"; eventId: string; attempts: number };

export async function emitRiverStatusChange(
  deps: RiverWebhookDeps,
  change: StatusChange,
): Promise<EmitResult> {
  const now = deps.now ?? Date.now;
  const orderRef = deps.db.collection(RIVER_COLLECTIONS.orders).doc(change.orderId);
  const eventId = webhookEventId(change.orderId, change.status);
  const eventRef = deps.db.collection(RIVER_COLLECTIONS.webhookEvents).doc(eventId);
  const nowTs = Timestamp.fromMillis(now());

  const prep = await deps.db.runTransaction(async (t) => {
    const snap = await t.get(orderRef);
    if (!snap.exists) return { skip: "order_index_missing" } as const;
    const index = snap.data() as RiverOrderIndexDoc;
    if (index.status === "creating") return { skip: "order_creating" } as const;
    const from = index.status as RiverOrderStatus;
    if (!isAllowedTransition(from, change.status)) return { skip: "no_transition" } as const;
    const ev = await t.get(eventRef);
    if (ev.exists) return { skip: "event_exists" } as const;
    t.update(orderRef, {
      status: change.status,
      statusUpdatedAt: nowTs,
      updatedAt: nowTs,
      ...(change.transactionId ? { transactionId: change.transactionId } : {}),
    });
    t.create(eventRef, {
      orderId: change.orderId,
      status: change.status,
      previousStatus: from,
      state: "pending",
      attempts: 0,
      createdAt: nowTs,
      expireAt: Timestamp.fromMillis(now() + RIVER_LIMITS.webhookEventTtlDays * 86400000),
    });
    return { index, from } as const;
  });
  if ("skip" in prep) return { outcome: "skipped", reason: prep.skip as string };

  const { index, from } = prep;
  const tx = change.transaction;
  if (change.status === "completed") {
    const providerBaseCentavos = tx
      ? Math.round(Number(tx.totalAmount || 0) * 100) || index.estimatedTotalCentavos
      : index.estimatedTotalCentavos;
    const isOnlinePaid = index.payment?.status === "paid";
    const riverMarginCentavos = index.riverPricing?.riverMarginCentavos ?? 0;
    await settleRiverOrderWallet(deps.db, {
      shopId: index.shopId,
      orderId: change.orderId,
      referenceId: index.referenceId,
      providerBaseCentavos,
      riverMarginCentavos,
      isOnlinePaid,
      nowMs: now(),
    }).catch((err) => {
      logger.warn("river_bridge_wallet_settle_failed", {
        orderId: change.orderId,
        error: err instanceof Error ? err.message : "error",
      });
    });
  }
  const reasonCode = change.reasonCode ??
    (change.status === "cancelled" && index.cancelledBy === "customer" ?
      "customer_cancelled" : undefined);
  // openapi WebhookEvent. `id` is also the Idempotency-Key (Bridge checks they match).
  const payload = {
    id: eventId,
    type: `order.${change.status}`,
    occurredAt: new Date(now()).toISOString(),
    data: {
      orderId: change.orderId,
      reference: index.referenceId,
      status: change.status,
      customerRef: index.customerRef,
      shopId: index.shopId,
      previousStatus: from,
      ...(reasonCode ? { reasonCode } : {}),
      ...(tx ? { totalCentavos: Math.round(Number(tx.totalAmount || 0) * 100) || 0 } : {}),
      ...riverDeliveryFields(change.status, tx),
    },
  };
  const body = JSON.stringify(payload);
  if (Buffer.byteLength(body) > RIVER_LIMITS.maxBodyBytes) {
    await eventRef.update({ state: "failed", lastError: "body_too_large" });
    return { outcome: "failed", eventId, attempts: 0 };
  }

  const http = deps.http ?? defaultHttp;
  const mint = deps.mintIdToken ?? createGoogleIdTokenMinter();
  const sleep = deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const delays = deps.retryDelaysMs ?? [0, 1000, 4000];

  let attempts = 0;
  let lastStatus = 0;
  let outcome: "delivered" | "failed" | "rejected" = "failed";
  let path = "";
  for (const delay of delays) {
    if (delay > 0) await sleep(delay);
    attempts++;
    try {
      const hook = await deps.keyrings.getWebhookKeyring();
      const url = new URL(hook.url);
      if (url.protocol !== "https:") throw new Error("WEBHOOK_URL_NOT_HTTPS");
      path = webhookSignedPath(url);
      const idToken = await mint(hook.audience);
      const signed = signRequest({
        method: "POST",
        pathWithQuery: path,
        body,
        keyId: hook.signingKeyId,
        secret: hook.signingSecret,
        authorization: `Bearer ${idToken}`,
        idempotencyKey: eventId,
        now: new Date(now()),
      });
      const r = await http(hook.url, { method: "POST", headers: signed.headers, body });
      lastStatus = r.status;
      if (r.status >= 200 && r.status < 300) {
        outcome = "delivered";
        break;
      }
      if (r.status >= 400 && r.status < 500 && r.status !== 408 && r.status !== 429) {
        outcome = "rejected";
        break;
      }
    } catch (e) {
      lastStatus = 0;
      logger.warn("river_bridge_webhook_attempt_failed", {
        eventId, orderId: change.orderId, attempt: attempts,
        error: e instanceof Error ? e.name : "error",
      });
    }
  }

  await eventRef.update({
    state: outcome,
    attempts,
    lastHttpStatus: lastStatus,
    updatedAt: Timestamp.fromMillis(now()),
  }).catch(() => undefined);
  await deps.audit.record(
    {
      requestId: eventId, direction: "webhook", method: "POST", path: path || "/hooks/smart_refill",
      result: outcome === "delivered" ? "delivered" : "failed", status: lastStatus,
      reasonCode: outcome === "delivered" ? `order.${change.status}` : `webhook_${outcome}`,
      orderId: change.orderId,
    },
    now(),
  );
  return { outcome, eventId, attempts };
}
