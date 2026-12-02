/* Shared River Bridge test harness: app with fake deps + a reference signer. */
import express from "express";
import request from "supertest";
import { randomUUID } from "node:crypto";
import type { Firestore } from "firebase-admin/firestore";
// The Bridge's own signer (vendored bridge-kit), exactly what River-Mobile-App callPartner uses.
import { signRequest } from "../../../river-bridge/bridge-kit/sign";
import type { OidcVerifier } from "../../../river-bridge/bridge-kit/verify";
import type { RiverRuntimeConfig } from "../../../river-bridge/river-config";
import {
  parseRequestKeyring,
  parseWebhookKeyring,
  type RiverKeyringProvider,
} from "../../../river-bridge/river-keyring";
import {
  createFirestoreIdempotencyStore,
  createFirestoreNonceStore,
  type RiverAuditEntry,
  type RiverAuditSink,
} from "../../../river-bridge/river-stores";
import { RiverShopsService } from "../../../river-bridge/river-shops-service";
import { RiverOrdersService, type RiverOrdersDeps } from "../../../river-bridge/river-orders-service";
import { createRiverBridgeRouter } from "../../../river-bridge/river-routes";
import { FakeFirestore } from "./fake-firestore";
import { encodeGeohash } from "../../../river-bridge/river-geo";

export const BRIDGE_SA = "river-bridge@rivermobile-ph.iam.gserviceaccount.com";
export const OTHER_SA = "someone-else@evil-project.iam.gserviceaccount.com";
export const DEV_BASE =
  "https://asia-southeast1-aquaflow-management-suite.cloudfunctions.net/smartrefillV3ApiDev/river";
/** Bridge registry default audience: `${RIVER_APP_SMART_REFILL_BASE_URL}/v1`. */
export const AUDIENCE = `${DEV_BASE}/v1`;
export const SECRET_V1 = "dev-request-secret-v1-0123456789abcdef0123456789";
export const SECRET_V2 = "dev-request-secret-v2-fedcba9876543210fedcba9876";
export const SECRET_OLD = "dev-request-secret-v0-retired-000000000000000000";
export const WEBHOOK_SECRET = "dev-webhook-secret-v1-aaaaaaaaaaaaaaaaaaaaaaaaaaaa";
export const VALID_TOKEN = "eyJ.valid-oidc.sig";
export const WRONG_AUD_TOKEN = "eyJ.wrong-aud.sig";
export const OTHER_SA_TOKEN = "eyJ.other-sa.sig";
export const ALL_SCOPES = ["shops:read", "orders:read", "orders:write"];

export function requestKeyringJson(overrides: Partial<Record<string, unknown>> = {}) {
  return JSON.stringify({
    allowedCallers: [BRIDGE_SA],
    audience: AUDIENCE,
    keys: [
      { keyId: "bridge-to-smart_refill-dev-v1", secret: SECRET_V1, status: "active", scopes: ALL_SCOPES },
      { keyId: "bridge-to-smart_refill-dev-v2", secret: SECRET_V2, status: "active", scopes: ALL_SCOPES },
      { keyId: "bridge-to-smart_refill-dev-v0", secret: SECRET_OLD, status: "retired", scopes: ALL_SCOPES },
    ],
    ...overrides,
  });
}

export function webhookKeyringJson(overrides: Partial<Record<string, unknown>> = {}) {
  return JSON.stringify({
    url: "https://bridge.example.test/bridge/hooks/smart_refill",
    audience: "https://bridge.example.test/bridge/hooks/smart_refill",
    signingKeyId: "smart_refill-to-bridge-dev-v1",
    keys: [{ keyId: "smart_refill-to-bridge-dev-v1", secret: WEBHOOK_SECRET, status: "active" }],
    ...overrides,
  });
}

export function staticKeyrings(reqJson = requestKeyringJson(), hookJson = webhookKeyringJson()):
  RiverKeyringProvider {
  return {
    getRequestKeyring: async () => parseRequestKeyring(reqJson, "dev"),
    getWebhookKeyring: async () => parseWebhookKeyring(hookJson, "dev"),
  };
}

/** Same contract as bridge-kit googleOidcVerifier: returns identity or throws. */
export const fakeOidc: OidcVerifier = {
  async verify(token, audience) {
    if (token === VALID_TOKEN) return { email: BRIDGE_SA, audience };
    if (token === OTHER_SA_TOKEN) return { email: OTHER_SA, audience };
    if (token === WRONG_AUD_TOKEN) return { email: BRIDGE_SA, audience: "https://other.example/v1" };
    throw new Error("oidc");
  },
};

export class MemoryAudit implements RiverAuditSink {
  entries: RiverAuditEntry[] = [];
  async record(entry: RiverAuditEntry) {
    this.entries.push(entry);
  }
}

export const DEV_CONFIG: RiverRuntimeConfig = {
  enabled: true,
  env: "dev",
  databaseId: "riverdb-dev",
  requestSecretId: "bridge-to-smart_refill-dev",
  webhookSecretId: "smart_refill-to-bridge-dev",
  projectId: "aquaflow-management-suite",
  emulator: true,
};

export const NOW_MS = Date.UTC(2026, 10, 23, 6, 0, 0);

export type Harness = ReturnType<typeof buildHarness>;

export function buildHarness(opts: {
  config?: Partial<RiverRuntimeConfig>;
  keyrings?: RiverKeyringProvider;
  orders?: Partial<RiverOrdersDeps>;
  now?: () => number;
} = {}) {
  const db = new FakeFirestore();
  const audit = new MemoryAudit();
  const now = opts.now ?? (() => NOW_MS);
  const fdb = db as unknown as Firestore;
  const shops = new RiverShopsService(fdb);
  const createPendingCalls: any[] = [];
  const cancelTxCalls: any[] = [];
  const paymentCalls: any[] = [];
  const orders = new RiverOrdersService({
    db: fdb,
    env: "dev",
    shops,
    now,
    createPendingSubmission: async (shopId, customerId, payload, extraMetadata) => {
      createPendingCalls.push({ shopId, customerId, payload, extraMetadata });
      const id = `sub${createPendingCalls.length}`;
      const referenceId = `TX-261123-AB${createPendingCalls.length}`;
      db.put(`businesses/${shopId}/raw_submissions/${id}`, {
        businessId: shopId, customerId, referenceId, submissionType: "PLACE_ORDER",
        status: "pending_review", payload, metadata: { legalAgreed: true, ...extraMetadata },
      });
      return { id, referenceId };
    },
    cancelAcceptedTransaction: async (shopId, txId, note) => {
      cancelTxCalls.push({ shopId, txId, note });
      const p = `businesses/${shopId}/transactions/${txId}`;
      db.put(p, { ...db.get(p), deliveryStatus: "cancelled", notes: note });
    },
    recordTransactionPayment: async (shopId, txId, payment) => {
      paymentCalls.push({ shopId, txId, ...payment });
      const p = `businesses/${shopId}/transactions/${txId}`;
      const tx = db.get(p) ?? {};
      const rows = Array.isArray(tx.payments) ? tx.payments : [];
      if (rows.some((r: { id: string }) => r.id === payment.paymentId)) return "already_settled";
      const owed = Math.max(0, (tx.totalAmount ?? 0) - (tx.amountPaid ?? 0));
      const amount = Math.min(payment.amountPesos, owed);
      if (amount <= 0) return "already_settled";
      db.put(p, {
        ...tx, paymentMethod: payment.method, amountPaid: (tx.amountPaid ?? 0) + amount,
        paymentStatus: (tx.amountPaid ?? 0) + amount >= (tx.totalAmount ?? 0) ? "paid" : "partial",
        payments: [
          ...rows,
          { id: payment.paymentId, amount, method: payment.method, notes: payment.note },
        ],
      });
      return "applied";
    },
    ...opts.orders,
  });
  const router = createRiverBridgeRouter({
    config: { ...DEV_CONFIG, ...opts.config },
    keyrings: opts.keyrings ?? staticKeyrings(),
    oidc: fakeOidc,
    nonces: createFirestoreNonceStore(fdb),
    idempotency: createFirestoreIdempotencyStore(fdb),
    audit,
    shops,
    orders,
    now,
    rateLimits: false,
  });
  const app = express();
  app.set("trust proxy", 1);
  app.use("/river/v1", router);
  return { app, db, audit, createPendingCalls, cancelTxCalls, paymentCalls, now };
}

export type SignOpts = {
  method?: string;
  path: string;
  body?: unknown;
  rawBody?: string;
  keyId?: string;
  secret?: string;
  token?: string | null;
  timestamp?: string;
  nonce?: string;
  idempotencyKey?: string | null;
  proto?: string | null;
  signPath?: string;
  tamper?: (body: string) => string;
};

/** `/river/v1/x` -> `/v1/x`: what the Bridge signs (apiPrefix + path). */
export function bridgePath(p: string): string {
  return p.startsWith("/river/") ? p.slice("/river".length) : p;
}

/** Signs with bridge-kit signRequest, as the Bridge's callPartner does. */
export function signedHeaders(o: SignOpts, nowMs = NOW_MS) {
  const method = (o.method ?? "GET").toUpperCase();
  const body = o.rawBody ?? (o.body === undefined ? "" : JSON.stringify(o.body));
  const signed = signRequest({
    method,
    pathWithQuery: o.signPath ?? bridgePath(o.path),
    body,
    keyId: o.keyId ?? "bridge-to-smart_refill-dev-v1",
    secret: o.secret ?? SECRET_V1,
    authorization: `Bearer ${o.token ?? VALID_TOKEN}`,
    idempotencyKey: method !== "GET" && o.idempotencyKey !== null ?
      (o.idempotencyKey ?? `idem-${randomUUID()}`) : undefined,
    now: o.timestamp !== undefined ? new Date(Number(o.timestamp) * 1000) : new Date(nowMs),
    nonce: o.nonce,
  });
  const headers: Record<string, string> = { ...signed.headers };
  if (o.token === null) delete headers.Authorization;
  if (!body) delete headers["Content-Type"];
  if (o.proto !== null) headers["X-Forwarded-Proto"] = o.proto ?? "https";
  const sentBody = o.tamper ? o.tamper(body) : body;
  return { headers, body: sentBody, nonce: signed.nonce, ts: headers["X-River-Timestamp"] };
}

export function seedListedShop(db: FakeFirestore, id: string, over: Record<string, unknown> = {}) {
  const lat = (over.lat as number) ?? 14.6507;
  const lng = (over.lng as number) ?? 121.0494;
  db.put(`businesses/${id}`, {
    businessName: `Station ${id}`,
    location: { lat, lng, address: `${id} Street, Quezon City` },
    logo: "https://cdn.example/logo.png",
    phone: "028123456",
    riverMobile: { listed: true, geohash: encodeGeohash(lat, lng, 9) },
    ...over,
  });
}

export function seedProducts(db: FakeFirestore, shopId: string) {
  db.put(`businesses/${shopId}/products/p-round`, {
    name: "Round 5gal", unitPrice: 30, active: true, showInCustomerOrder: true,
    containerItemId: "inv-round", sortOrder: 1,
  });
  db.put(`businesses/${shopId}/products/p-slim`, {
    name: "Slim 5gal", unitPrice: 27.5, active: true, sortOrder: 2,
  });
  db.put(`businesses/${shopId}/products/p-hidden`, {
    name: "Hidden", unitPrice: 99, active: true, showInCustomerOrder: false,
  });
  db.put(`businesses/${shopId}/products/p-inactive`, { name: "Old", unitPrice: 10, active: false });
  db.put(`businesses/${shopId}/products/p-item`, { name: "Cap", unitPrice: 5, itemOnly: true });
  db.put(`businesses/${shopId}/inventory_items/inv-round`, { name: "Round gallon container" });
}

export function send(
  h: Harness, o: Parameters<typeof signedHeaders>[0], nowMs = NOW_MS,
) {
  const s = signedHeaders(o, nowMs);
  const method = (o.method ?? "GET").toLowerCase() as "get" | "post";
  let r = request(h.app)[method](o.path);
  for (const [k, v] of Object.entries(s.headers)) r = r.set(k, v);
  return s.body ? r.send(s.body) : r;
}

export const orderBody = {
  shopId: "shopA",
  kind: "delivery",
  source: "river_mobile",
  customer: { ref: "cref_abcdef12", name: "Ana", phoneE164: "+639171234567" },
  lines: [{ id: "p-round", quantity: 2 }],
  address: "12 Mabini St, QC",
  location: { lat: 14.651, lng: 121.05 },
};

