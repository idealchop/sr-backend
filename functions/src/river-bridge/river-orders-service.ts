/**
 * River Mobile orders for Smart Refill.
 *
 * Reuses the QR portal PLACE_ORDER path (RawSubmissionService.createPending): the order lands
 * in `businesses/{shopId}/raw_submissions` as `pending_review`, which owners see live at the top
 * of My Area (the only place incoming online orders wait for Accept or Decline). River orders
 * skip the QR portal plan gate and cap, so Partner (plan code `free`) stations receive them.
 * When the owner accepts, the existing processor creates `businesses/{shopId}/transactions/{id}`
 * with the same `referenceId`, now tagged `source: "river_mobile"` + `riverOrderId`.
 *
 * Container collection rides the same PLACE_ORDER as `returnContainers` (that is how the live
 * portal books a collection; REQUEST_COLLECTION submissions are not shown in the owner queue).
 *
 * `river_bridge_orders/{orderId}` is a small index (no phone numbers) so GET/cancel only touch
 * orders this client created, and so webhooks can find the order by id.
 */
import { randomBytes } from "node:crypto";
import type { Firestore } from "firebase-admin/firestore";
import { Timestamp } from "firebase-admin/firestore";
import { catalogKeyForProduct } from "../services/products/product-catalog";
import type { DeliveryProduct } from "../services/products/product-types";
import type { RawSubmissionPayload } from "../services/portal/raw-submission-types";
import { RIVER_COLLECTIONS, RIVER_LIMITS, type RiverEnv } from "./river-config";
import { RiverHttpError } from "./river-problem";
import type { RiverShopsService } from "./river-shops-service";
import { CONTAINER_ITEM_PREFIX, toCentavos } from "./river-shops-service";
import { isRiverAddOnId, priceRiverAddOns, riverAddOnById } from "./river-addons";
import {
  RIVER_OPEN_STATUSES,
  riverDeliveryFields,
  mapSubmissionStatus,
  mapTransactionDeliveryStatus,
  type RiverOrderStatus,
} from "./river-status";

export const ORDER_LIMITS = {
  maxItems: 20,
  maxContainers: 10,
  maxQty: 50,
  nameMax: 80,
  addressMax: 300,
  scheduleMaxDaysAhead: 14,
} as const;

export type CreateOrderInput = {
  kind: "delivery";
  shopId: string;
  customer: { ref: string; name: string; phone: string };
  items: Array<{ productId: string; qty: number }>;
  containers: Array<{ containerId: string; qty: number }>;
  /** Canonical River add-on lines (river-addon-*), priced by Smart Refill. */
  addOns: Array<{ id: string; qty: number }>;
  /** Set by the River Bridge when it verified the customer's monthly bill is 4,500+. */
  sanitaryIncluded?: boolean;
  address: { line: string; lat: number; lng: number };
  notes?: string;
  externalRef?: string;
  scheduledFor?: string;
  /** Optional locked pricing metadata from River Bridge (provider base vs River margin). */
  riverPricing?: {
    providerBaseCentavos?: number;
    customerPriceCentavos?: number;
    riverMarginCentavos?: number;
    hasRiverEquipment?: boolean;
  };
};

/** openapi `Order`. */
export type RiverOrder = {
  orderId: string;
  shopId: string;
  reference: string;
  status: RiverOrderStatus;
  source: "river_mobile";
  totalCentavos: number;
  currency: "PHP";
  updatedAt: string;
  reasonCode?: string;
  /** Completed orders only: what the station recorded at drop-off. */
  deliveredGallons?: number;
  deliveryProofUrl?: string;
  deliveredAt?: string;
};

export type RiverCallerContext = { callerEmail: string; keyId: string };

/** Body of POST /v1/orders/{id}/payment (Bridge -> Smart Refill, after PayMongo confirms). */
export type RiverPaymentInput = {
  status: "paid";
  /** Raw method from the Bridge: online, gcash, paymaya, grab_pay, card. */
  method: string;
  amountCentavos: number;
  /** PayMongo payment id (pay_...). Idempotency identity for this payment. */
  reference: string;
  paidAt?: string;
};

export type RiverPaymentRecord = {
  status: "paid";
  method: string;
  amountCentavos: number;
  reference: string;
  paidAt: string;
  recordedAt: Timestamp;
  /** Where it landed: the pending submission, the transaction ledger, or nowhere (order closed). */
  applied: "submission" | "transaction" | "none";
};

export const PAYMENT_METHODS = ["online", "gcash", "paymaya", "grab_pay", "card"] as const;

/** Ledger method Smart Refill uses for each River method (card is "other"). */
export function ledgerMethodFor(method: string): "digital_wallet" | "other" {
  return method === "card" ? "other" : "digital_wallet";
}

export type RiverOrderIndexDoc = {
  orderId: string;
  env: RiverEnv;
  shopId: string;
  callerEmail: string;
  keyId: string;
  customerRef: string;
  customerId: string;
  submissionId: string;
  referenceId: string;
  transactionId?: string;
  kind: "delivery";
  status: RiverOrderStatus | "creating";
  cancelledBy?: "customer" | "station";
  lines: Array<{ productId: string; name: string; qty: number; unitPriceCentavos: number; addOn?: boolean }>;
  containers: Array<{ containerId: string; name: string; qty: number }>;
  estimatedTotalCentavos: number;
  riverPricing?: {
    providerBaseCentavos?: number;
    customerPriceCentavos?: number;
    riverMarginCentavos?: number;
    hasRiverEquipment?: boolean;
  };
  externalRef?: string;
  /** Set once the Bridge reports an online (PayMongo) payment. Absent = pay at the shop. */
  payment?: RiverPaymentRecord;
  createdAt: Timestamp;
  updatedAt: Timestamp;
  statusUpdatedAt: Timestamp;
};

export type RiverOrdersDeps = {
  db: Firestore;
  env: RiverEnv;
  shops: RiverShopsService;
  createPendingSubmission: (
    shopId: string,
    customerId: string,
    payload: RawSubmissionPayload,
    extraMetadata: Record<string, unknown>,
  ) => Promise<{ id: string; referenceId: string }>;
  cancelAcceptedTransaction: (shopId: string, transactionId: string, note: string) => Promise<void>;
  /**
   * Adds one paid row to an accepted transaction's ledger. Must be idempotent on `paymentId`
   * (returns "already_settled" when the row exists or nothing is owed).
   */
  recordTransactionPayment: (
    shopId: string,
    transactionId: string,
    payment: {
      paymentId: string;
      amountPesos: number;
      method: "digital_wallet" | "other";
      note: string;
    },
  ) => Promise<"applied" | "already_settled">;
  now: () => number;
  newOrderId?: () => string;
};

const bad = (detail: string) => new RiverHttpError(400, "invalid_request", "Bad Request", detail);

function obj(v: unknown, what: string): Record<string, unknown> {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw bad(`${what} must be an object`);
  return v as Record<string, unknown>;
}

function text(v: unknown, what: string, min: number, max: number): string {
  if (typeof v !== "string") throw bad(`${what} is required`);
  const s = v.trim();
  if (s.length < min || s.length > max) throw bad(`${what} must be ${min}-${max} characters`);
  return s;
}

function qty(v: unknown, what: string): number {
  if (!Number.isInteger(v) || (v as number) < 1 || (v as number) > ORDER_LIMITS.maxQty) {
    throw bad(`${what} must be an integer 1..${ORDER_LIMITS.maxQty}`);
  }
  return v as number;
}

const ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const REF_RE = /^[A-Za-z0-9_.:=-]{8,128}$/;
const PH_MOBILE_E164 = /^\+639\d{9}$/;

/**
 * openapi OrderCreate. Smart Refill supports kind `delivery` only. Lines are catalog ids:
 * product ids, or `container:<inventoryItemId>` for an empty-container collection.
 */
export function parseCreateOrderBody(raw: unknown, nowMs: number): CreateOrderInput {
  const b = obj(raw, "body");
  if (b.source !== "river_mobile") throw bad("source must be \"river_mobile\"");
  if (b.kind !== "delivery") throw bad("kind must be \"delivery\" for Smart Refill");
  if (b.fulfillment !== undefined && b.fulfillment !== "delivery") {
    throw bad("fulfillment must be \"delivery\"");
  }
  const shopId = typeof b.shopId === "string" ? b.shopId : "";
  if (!ID_RE.test(shopId)) throw bad("shopId is required");

  const c = obj(b.customer, "customer");
  const ref = typeof c.ref === "string" ? c.ref : "";
  if (!REF_RE.test(ref)) throw bad("customer.ref must be 8-128 [A-Za-z0-9_.:=-]");
  const name = text(c.name, "customer.name", 2, ORDER_LIMITS.nameMax);
  const phone = typeof c.phoneE164 === "string" ? c.phoneE164.trim() : "";
  // River Mobile allows signed-in customers without a phone, including migrated accounts.
  const noPhone = c.phoneE164 === undefined || c.phoneE164 === null ||
    (typeof c.phoneE164 === "string" && phone === "");
  if (!noPhone && !PH_MOBILE_E164.test(phone)) {
    throw bad("customer.phoneE164 must be a PH mobile in E.164 (+639...)");
  }

  const linesRaw = b.lines;
  if (!Array.isArray(linesRaw) || linesRaw.length < 1 || linesRaw.length > ORDER_LIMITS.maxItems) {
    throw bad(`lines must be an array of 1..${ORDER_LIMITS.maxItems}`);
  }
  const items: CreateOrderInput["items"] = [];
  const containers: CreateOrderInput["containers"] = [];
  const addOns: CreateOrderInput["addOns"] = [];
  linesRaw.forEach((r, i) => {
    const o = obj(r, `lines[${i}]`);
    const id = typeof o.id === "string" ? o.id : "";
    const q = qty(o.quantity === undefined ? 1 : o.quantity, `lines[${i}].quantity`);
    if (isRiverAddOnId(id)) {
      if (!riverAddOnById(id)) throw bad(`lines[${i}].id is not a known River add-on`);
      addOns.push({ id, qty: q });
    } else if (id.startsWith(CONTAINER_ITEM_PREFIX)) {
      const containerId = id.slice(CONTAINER_ITEM_PREFIX.length);
      if (!ID_RE.test(containerId)) throw bad(`lines[${i}].id is invalid`);
      containers.push({ containerId, qty: q });
    } else {
      if (!ID_RE.test(id)) throw bad(`lines[${i}].id is required`);
      items.push({ productId: id, qty: q });
    }
  });
  if (containers.length > ORDER_LIMITS.maxContainers) {
    throw bad(`at most ${ORDER_LIMITS.maxContainers} container lines`);
  }
  if (new Set(items.map((i) => i.productId)).size !== items.length) throw bad("duplicate line id");
  if (new Set(containers.map((i) => i.containerId)).size !== containers.length) {
    throw bad("duplicate line id");
  }
  if (new Set(addOns.map((i) => i.id)).size !== addOns.length) throw bad("duplicate line id");
  const sanitaryIncluded = b.riverSanitaryIncluded === true;

  const line = text(b.address, "address", 3, ORDER_LIMITS.addressMax);
  const loc = obj(b.location, "location");
  const lat = Number(loc.lat);
  const lng = Number(loc.lng);
  if (typeof loc.lat !== "number" || typeof loc.lng !== "number" ||
    !Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    throw bad("location.lat and location.lng are required numbers");
  }

  let notes: string | undefined;
  if (b.notes !== undefined && b.notes !== null && b.notes !== "") {
    notes = text(b.notes, "notes", 1, RIVER_LIMITS.notesMaxChars);
  }

  let externalRef: string | undefined;
  if (b.externalRef !== undefined && b.externalRef !== null && b.externalRef !== "") {
    externalRef = text(b.externalRef, "externalRef", 1, 128);
  }

  let scheduledFor: string | undefined;
  if (b.slot !== undefined && b.slot !== null) {
    const slot = obj(b.slot, "slot");
    const t = typeof slot.start === "string" ? Date.parse(slot.start) : NaN;
    if (!Number.isFinite(t)) throw bad("slot.start must be ISO 8601");
    if (t < nowMs - 60 * 60 * 1000 || t > nowMs + ORDER_LIMITS.scheduleMaxDaysAhead * 86400000) {
      throw bad("slot.start must be within the next 14 days");
    }
    scheduledFor = new Date(t).toISOString();
  }

  let riverPricing: CreateOrderInput["riverPricing"];
  if (b.riverPricing && typeof b.riverPricing === "object" && !Array.isArray(b.riverPricing)) {
    const rp = b.riverPricing as Record<string, unknown>;
    const num = (v: unknown) => (typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 10_000_000 ? v : undefined);
    riverPricing = {
      ...(num(rp.providerBaseCentavos) !== undefined ? { providerBaseCentavos: num(rp.providerBaseCentavos) } : {}),
      ...(num(rp.customerPriceCentavos) !== undefined ? { customerPriceCentavos: num(rp.customerPriceCentavos) } : {}),
      ...(num(rp.riverMarginCentavos) !== undefined ? { riverMarginCentavos: num(rp.riverMarginCentavos) } : {}),
      ...(typeof rp.hasRiverEquipment === "boolean" ? { hasRiverEquipment: rp.hasRiverEquipment } : {}),
    };
  }

  return {
    kind: "delivery", shopId, customer: { ref, name, phone }, items, containers, addOns, sanitaryIncluded,
    address: { line, lat, lng }, ...(notes ? { notes } : {}),
    ...(externalRef ? { externalRef } : {}),
    ...(scheduledFor ? { scheduledFor } : {}),
    ...(riverPricing ? { riverPricing } : {}),
  };
}

/** openapi PaymentUpdate. Only `paid` is accepted; refunds are not part of v1. */
export function parsePaymentBody(raw: unknown): RiverPaymentInput {
  const b = obj(raw, "body");
  if (b.status !== "paid") throw bad("status must be \"paid\"");
  const method = typeof b.method === "string" ? b.method : "";
  if (!(PAYMENT_METHODS as readonly string[]).includes(method)) {
    throw bad(`method must be one of ${PAYMENT_METHODS.join(", ")}`);
  }
  if (!Number.isInteger(b.amountCentavos) || (b.amountCentavos as number) < 1 ||
    (b.amountCentavos as number) > 10_000_000) {
    throw bad("amountCentavos must be an integer 1..10000000");
  }
  const reference = typeof b.reference === "string" ? b.reference.trim() : "";
  if (!/^[A-Za-z0-9_.:=-]{4,128}$/.test(reference)) throw bad("reference is required");
  let paidAt: string | undefined;
  if (b.paidAt !== undefined && b.paidAt !== null && b.paidAt !== "") {
    const t = typeof b.paidAt === "string" ? Date.parse(b.paidAt) : NaN;
    if (!Number.isFinite(t)) throw bad("paidAt must be ISO 8601");
    paidAt = new Date(t).toISOString();
  }
  return {
    status: "paid", method, amountCentavos: b.amountCentavos as number, reference,
    ...(paidAt ? { paidAt } : {}),
  };
}

/** Phone spellings Smart Refill owners commonly store for the same PH mobile. */
export function phoneLookupVariants(e164: string): string[] {
  const local10 = e164.replace(/^\+63/, "");
  return [e164, `63${local10}`, `0${local10}`, local10];
}

export function localPhFormat(e164: string): string {
  return `0${e164.replace(/^\+63/, "")}`;
}

function iso(v: unknown): string | null {
  if (!v) return null;
  if (typeof (v as Timestamp).toDate === "function") return (v as Timestamp).toDate().toISOString();
  if (typeof v === "string") return v;
  return null;
}

export class RiverOrdersService {
  constructor(private readonly deps: RiverOrdersDeps) {}

  private ordersCol() {
    return this.deps.db.collection(RIVER_COLLECTIONS.orders);
  }

  /** Links to an existing station customer by phone (never creates a login). */
  async findCustomerByPhone(
    shopId: string,
    e164: string,
  ): Promise<{ id: string; pricing: Record<string, number> } | null> {
    const snap = await this.deps.db
      .collection("businesses")
      .doc(shopId)
      .collection("customers")
      .where("phone", "in", phoneLookupVariants(e164))
      .limit(2)
      .get();
    if (snap.docs.length !== 1) return null; // none, or ambiguous -> owner links at review
    const d = snap.docs[0];
    const data = (d.data() || {}) as Record<string, unknown>;
    const pricing = data.pricing && typeof data.pricing === "object" ?
      data.pricing as Record<string, number> : {};
    return { id: d.id, pricing };
  }

  /**
   * The index `status` only moves when the status trigger runs. If a trigger fails (it did
   * in dev: OOM at startup), cancelled/declined/completed orders stay "requested" and lock
   * the customer out. So when the capped query is full, each hit is re-checked against its
   * submission/transaction (at most cap x 2 extra reads) and stale ones are healed.
   */
  async assertOpenOrderCap(shopId: string, customerRef: string): Promise<void> {
    const cap = RIVER_LIMITS.maxOpenOrdersPerCustomerPerShop;
    const query = () => this.ordersCol()
      .where("shopId", "==", shopId)
      .where("customerRef", "==", customerRef)
      .where("status", "in", [...RIVER_OPEN_STATUSES, "creating"])
      .limit(cap)
      .get();
    for (let pass = 0; pass < 2; pass++) {
      const snap = await query();
      if (snap.docs.length < cap) return;
      let healed = 0;
      for (const d of snap.docs) {
        if (await this.healIfStale(d.id, d.data() as RiverOrderIndexDoc)) healed++;
      }
      if (healed === 0) break;
    }
    throw new RiverHttpError(409, "too_many_open_requests", "Conflict",
      "this customer already has 3 open requests at the shop");
  }

  /** True when the index said open but the station side says closed (index is updated). */
  private async healIfStale(orderId: string, index: RiverOrderIndexDoc): Promise<boolean> {
    const ref = this.ordersCol().doc(orderId);
    const nowMs = this.deps.now();
    const ts = Timestamp.fromMillis(nowMs);
    if (index.status === "creating" || !index.submissionId) {
      const created = (index.createdAt as Timestamp | undefined)?.toMillis?.() ?? nowMs;
      if (nowMs - created < 10 * 60 * 1000) return false; // still being created
      await ref.update({ status: "declined", staleHealedAt: ts, updatedAt: ts });
      return true;
    }
    const { sub, tx, txId } = await this.loadSubmissionAndTx(index);
    const current = RiverOrdersService.resolveStatus(index, sub, tx);
    if ((RIVER_OPEN_STATUSES as string[]).includes(current.status)) return false;
    await ref.update({
      status: current.status, statusUpdatedAt: ts, updatedAt: ts, staleHealedAt: ts,
      ...(txId ? { transactionId: txId } : {}),
    });
    return true;
  }

  async createOrder(ctx: RiverCallerContext, input: CreateOrderInput) {
    const nowMs = this.deps.now();
    await this.deps.shops.getListedShopDoc(input.shopId);
    const products = await this.deps.shops.listOrderableProducts(input.shopId);
    const byId = new Map<string, DeliveryProduct>(products.map((p) => [p.id, p]));
    for (const it of input.items) {
      if (!byId.has(it.productId)) throw bad(`productId ${it.productId} is not orderable`);
    }
    // Station add-on rows may be hidden from customer ordering; still use their price when listed.
    let addOnProducts: Array<{ name: string; unitPrice: number }> = products;
    if ((input.addOns ?? []).length > 0) {
      const snap = await this.deps.db.collection("businesses").doc(input.shopId).collection("products").limit(200).get();
      addOnProducts = snap.docs.map((d) => {
        const data = (d.data() || {}) as Record<string, unknown>;
        return { name: String(data.name ?? ""), unitPrice: Number(data.unitPrice ?? data.price ?? NaN) };
      });
    }
    const addOnLines = priceRiverAddOns(input.addOns ?? [], addOnProducts, input.sanitaryIncluded === true);
    let containerNames = new Map<string, string>();
    if (input.containers.length > 0) {
      const allowed = await this.deps.shops.listCollectibleContainers(input.shopId, products);
      containerNames = new Map(allowed.map((c) => [c.id, c.name]));
      for (const c of input.containers) {
        if (!containerNames.has(c.containerId)) {
          throw bad(`containerId ${c.containerId} is not collectible`);
        }
      }
    }

    await this.assertOpenOrderCap(input.shopId, input.customer.ref);
    const customer = input.customer.phone ?
      await this.findCustomerByPhone(input.shopId, input.customer.phone) : null;

    // Same pricing rule as the portal/processor: suki override, else station list price.
    const lines = input.items.map((it) => {
      const p = byId.get(it.productId)!;
      const key = catalogKeyForProduct(p);
      const override = customer?.pricing?.[key];
      const unitPesos = typeof override === "number" && Number.isFinite(override) && override >= 0 ?
        override : p.unitPrice;
      return {
        productId: p.id, name: p.name, catalogKey: key, qty: it.qty,
        unitPesos, unitPriceCentavos: toCentavos(unitPesos),
      };
    });
    const estimatedTotalCentavos =
      lines.reduce((s, l) => s + l.unitPriceCentavos * l.qty, 0) +
      addOnLines.reduce((s, l) => s + l.unitPriceCentavos * l.qty, 0);
    const containers = input.containers.map((c) => ({
      containerId: c.containerId, name: containerNames.get(c.containerId) || "Container", qty: c.qty,
    }));

    const orderId = this.deps.newOrderId?.() ?? `sro_${randomBytes(12).toString("hex")}`;
    const ts = Timestamp.fromMillis(nowMs);
    const indexRef = this.ordersCol().doc(orderId);
    const indexDoc: RiverOrderIndexDoc = {
      orderId, env: this.deps.env, shopId: input.shopId, callerEmail: ctx.callerEmail,
      keyId: ctx.keyId, customerRef: input.customer.ref, customerId: customer?.id ?? "",
      submissionId: "", referenceId: "", kind: "delivery", status: "creating",
      lines: [
        ...lines.map(({ productId, name, qty: q, unitPriceCentavos }) =>
          ({ productId, name, qty: q, unitPriceCentavos })),
        ...addOnLines.map(({ productId, name, qty: q, unitPriceCentavos }) =>
          ({ productId, name, qty: q, unitPriceCentavos, addOn: true as const })),
      ],
      containers, estimatedTotalCentavos,
      ...(input.riverPricing ? { riverPricing: input.riverPricing } : {}),
      ...(input.externalRef ? { externalRef: input.externalRef } : {}),
      createdAt: ts, updatedAt: ts, statusUpdatedAt: ts,
    };
    await indexRef.create(indexDoc);

    const payload: RawSubmissionPayload = {
      type: "delivery",
      profile: { name: input.customer.name, phone: input.customer.phone ? localPhFormat(input.customer.phone) : "" },
      refillItems: lines.map((l) => ({
        type: l.catalogKey, qty: l.qty, productId: l.productId, unitPrice: l.unitPesos,
      })),
      // Add-ons are stored apart from water refills so they are never counted as delivered gallons.
      inventoryItems: [],
      ...(addOnLines.length > 0 ?
        { riverAddOns: addOnLines.map((l) => ({ id: l.productId, name: l.name, qty: l.qty, unitPrice: l.unitPriceCentavos / 100 })) } :
        {}),
      ...(addOnLines.length > 0 ? { riverAddOnsTotal: addOnLines.reduce((s, l) => s + l.unitPriceCentavos * l.qty, 0) / 100 } : {}),
      ...(containers.length > 0 ?
        { returnContainers: containers.map((c) => ({ inventoryId: c.containerId, qty: c.qty })) } :
        {}),
      address: {
        line: input.address.line, formatted: input.address.line,
        latitude: input.address.lat, longitude: input.address.lng,
      },
      ...(estimatedTotalCentavos > 0 ? { totalAmount: estimatedTotalCentavos / 100 } : {}),
      payment: { method: "cash", amountPaid: 0 },
      notes: input.notes ? `River Mobile: ${input.notes}` : "River Mobile order",
      ...(input.scheduledFor ? { scheduledAt: input.scheduledFor } : {}),
      ...(lines.length === 0 && containers.length > 0 ? { collectionOnly: true } : {}),
    };

    let created: { id: string; referenceId: string };
    try {
      created = await this.deps.createPendingSubmission(
        input.shopId,
        customer?.id ?? "",
        payload,
        { sourceChannel: "river_mobile", riverOrderId: orderId, riverCustomerRef: input.customer.ref },
      );
    } catch (e) {
      await indexRef.delete().catch(() => undefined);
      const err = e as { code?: unknown };
      if (err?.code === "ONLINE_ORDER_LIMIT_EXCEEDED") {
        throw new RiverHttpError(409, "shop_unavailable", "Shop cannot take online orders right now");
      }
      throw e;
    }

    await indexRef.update({
      submissionId: created.id,
      referenceId: created.referenceId,
      status: "requested",
      updatedAt: ts,
      statusUpdatedAt: ts,
    });

    const out: RiverOrder = {
      orderId,
      shopId: input.shopId,
      reference: created.referenceId,
      status: "requested",
      source: "river_mobile",
      totalCentavos: estimatedTotalCentavos,
      currency: "PHP",
      updatedAt: new Date(nowMs).toISOString(),
    };
    return out;
  }

  /** Only orders created through the Bridge by this caller; anything else is 404. */
  async loadOwnedIndex(ctx: RiverCallerContext, orderId: string) {
    if (!/^sro_[0-9a-f]{24}$/.test(orderId)) throw new RiverHttpError(404, "not_found", "Not Found");
    const ref = this.ordersCol().doc(orderId);
    const snap = await ref.get();
    const d = snap.exists ? (snap.data() as RiverOrderIndexDoc) : undefined;
    if (!d || d.callerEmail !== ctx.callerEmail || d.status === "creating" || !d.submissionId) {
      throw new RiverHttpError(404, "not_found", "Not Found");
    }
    return { ref, index: d };
  }

  private async loadSubmissionAndTx(index: RiverOrderIndexDoc) {
    const biz = this.deps.db.collection("businesses").doc(index.shopId);
    const subSnap = await biz.collection("raw_submissions").doc(index.submissionId).get();
    const sub = subSnap.exists ? (subSnap.data() as Record<string, unknown>) : undefined;
    let txId = index.transactionId || "";
    let tx: Record<string, unknown> | undefined;
    if (sub?.status === "processed") {
      if (txId) {
        const t = await biz.collection("transactions").doc(txId).get();
        tx = t.exists ? (t.data() as Record<string, unknown>) : undefined;
      } else if (index.referenceId) {
        const q = await biz.collection("transactions")
          .where("referenceId", "==", index.referenceId).limit(1).get();
        if (q.docs[0]) {
          txId = q.docs[0].id;
          tx = q.docs[0].data() as Record<string, unknown>;
        }
      }
    }
    return { sub, tx, txId };
  }

  static resolveStatus(
    index: RiverOrderIndexDoc,
    sub: Record<string, unknown> | undefined,
    tx: Record<string, unknown> | undefined,
  ): { status: RiverOrderStatus; reasonCode?: string } {
    if (tx) {
      const m = mapTransactionDeliveryStatus(tx.deliveryStatus);
      if (m) {
        if (m.status === "cancelled" && index.cancelledBy === "customer") {
          return { status: "cancelled", reasonCode: "customer_cancelled" };
        }
        return m;
      }
    }
    if (sub) {
      const m = mapSubmissionStatus(sub);
      if (m) return m;
    }
    const s = index.status;
    return { status: s === "creating" ? "requested" : s };
  }

  async getOrder(ctx: RiverCallerContext, orderId: string): Promise<RiverOrder> {
    const { index } = await this.loadOwnedIndex(ctx, orderId);
    const { sub, tx } = await this.loadSubmissionAndTx(index);
    return RiverOrdersService.toOrder(index, sub, tx);
  }

  static toOrder(
    index: RiverOrderIndexDoc,
    sub: Record<string, unknown> | undefined,
    tx: Record<string, unknown> | undefined,
  ): RiverOrder {
    const { status, reasonCode } = RiverOrdersService.resolveStatus(index, sub, tx);
    return {
      orderId: index.orderId,
      shopId: index.shopId,
      reference: index.referenceId,
      status,
      source: "river_mobile",
      totalCentavos: tx ? toCentavos(tx.totalAmount) : index.estimatedTotalCentavos,
      currency: "PHP",
      updatedAt: iso(tx?.updatedAt) ?? iso(sub?.processedAt) ?? iso(index.statusUpdatedAt) ??
        new Date(0).toISOString(),
      ...(reasonCode ? { reasonCode } : {}),
      ...riverDeliveryFields(status, tx),
    };
  }

  /** Customer cancel, only while `requested` or `accepted`. */
  /**
   * The Bridge tells us PayMongo took the money. Before the owner accepts, the payment rides on
   * the pending submission (so the accepted transaction is created already paid); after
   * acceptance it is appended to the transaction's payments[] ledger. Repeats with the same
   * `reference` are safe: the ledger row id is derived from it, and a fully applied record
   * answers 200 without touching anything. Pay-at-shop orders never call this (cash default).
   */
  async recordPayment(ctx: RiverCallerContext, orderId: string, input: RiverPaymentInput) {
    const { ref, index } = await this.loadOwnedIndex(ctx, orderId);
    const prior = index.payment;
    if (prior && prior.reference !== input.reference) {
      throw new RiverHttpError(409, "already_paid", "Conflict", "order already has a different payment");
    }
    if (prior && prior.applied !== "none" && prior.reference === input.reference) {
      return { orderId, payment: RiverOrdersService.paymentView(prior), duplicate: true };
    }

    const nowMs = this.deps.now();
    const ts = Timestamp.fromMillis(nowMs);
    const biz = this.deps.db.collection("businesses").doc(index.shopId);
    const subRef = biz.collection("raw_submissions").doc(index.submissionId);
    const capCentavos = index.estimatedTotalCentavos > 0 ?
      Math.min(input.amountCentavos, index.estimatedTotalCentavos) : input.amountCentavos;
    const paidAt = input.paidAt ?? new Date(nowMs).toISOString();
    const ledgerMethod = ledgerMethodFor(input.method);
    let applied: RiverPaymentRecord["applied"] = "none";

    const onSubmission = await this.deps.db.runTransaction(async (t) => {
      const snap = await t.get(subRef);
      if (!snap.exists || snap.get("status") !== "pending_review") return false;
      t.update(subRef, {
        "payload.payment": {
          amountPaid: capCentavos / 100,
          method: ledgerMethod,
          reference: input.reference,
          date: paidAt,
          confirmedByRider: false,
        },
      });
      return true;
    });
    if (onSubmission) {
      applied = "submission";
    } else {
      const { sub, tx, txId } = await this.loadSubmissionAndTx(index);
      if (sub?.status === "processed") {
        if (!tx || !txId) {
          // Accepted a moment ago; the transaction is not readable yet. The Bridge retries.
          throw new RiverHttpError(503, "order_not_ready", "Service Unavailable",
            "order is being accepted; retry shortly");
        }
        await this.deps.recordTransactionPayment(index.shopId, txId, {
          paymentId: `pay-river-${input.reference}`.slice(0, 120),
          amountPesos: capCentavos / 100,
          method: ledgerMethod,
          note: `Paid online via River Mobile (${input.method}) · ${input.reference}`,
        });
        applied = "transaction";
      }
    }

    const record: RiverPaymentRecord = {
      status: "paid", method: input.method, amountCentavos: input.amountCentavos,
      reference: input.reference, paidAt, recordedAt: ts, applied,
    };
    await ref.update({ payment: record, updatedAt: ts });
    return { orderId, payment: RiverOrdersService.paymentView(record), duplicate: false };
  }

  static paymentView(p: RiverPaymentRecord) {
    return {
      status: p.status, method: p.method, amountCentavos: p.amountCentavos,
      reference: p.reference, applied: p.applied,
    };
  }

  async cancelOrder(
    ctx: RiverCallerContext,
    orderId: string,
    reasonRaw: unknown,
  ): Promise<RiverOrder> {
    await this.cancelOrderInner(ctx, orderId, reasonRaw);
    return this.getOrder(ctx, orderId);
  }

  private async cancelOrderInner(ctx: RiverCallerContext, orderId: string, reasonRaw: unknown) {
    const reason = typeof reasonRaw === "string" && reasonRaw.trim() ?
      reasonRaw.trim().slice(0, 200) : "Cancelled in River Mobile";
    const { ref, index } = await this.loadOwnedIndex(ctx, orderId);
    const biz = this.deps.db.collection("businesses").doc(index.shopId);
    const { sub, tx, txId } = await this.loadSubmissionAndTx(index);
    const current = RiverOrdersService.resolveStatus(index, sub, tx);
    const ts = Timestamp.fromMillis(this.deps.now());

    if (current.status === "cancelled") {
      return { orderId, status: "cancelled" as const };
    }

    if (current.status === "requested") {
      const subRef = biz.collection("raw_submissions").doc(index.submissionId);
      // Mark the index first so the status webhook reports `cancelled`, not `declined`.
      await ref.update({ cancelledBy: "customer", updatedAt: ts });
      const ok = await this.deps.db.runTransaction(async (t) => {
        const s = await t.get(subRef);
        if (!s.exists || s.get("status") !== "pending_review") return false;
        t.update(subRef, {
          status: "cancelled",
          rejectReason: `CANCEL_REQUEST: River Mobile — ${reason}`.slice(0, 500),
          processedAt: ts,
        });
        return true;
      });
      if (!ok) {
        await ref.update({ cancelledBy: null, updatedAt: ts }).catch(() => undefined);
        throw new RiverHttpError(409, "not_cancellable", "Conflict", "order can no longer change");
      }
      return { orderId, status: "cancelled" as const };
    }

    if (current.status === "accepted" && tx && txId &&
      (tx.deliveryStatus === "pending" || tx.deliveryStatus === "placed")) {
      await ref.update({ cancelledBy: "customer", updatedAt: ts });
      try {
        await this.deps.cancelAcceptedTransaction(
          index.shopId, txId, `Cancelled by customer via River Mobile: ${reason}`,
        );
      } catch (e) {
        await ref.update({ cancelledBy: null, updatedAt: ts }).catch(() => undefined);
        throw e;
      }
      return { orderId, status: "cancelled" as const };
    }

    throw new RiverHttpError(409, "not_cancellable", "Conflict", "order can no longer change");
  }
}
