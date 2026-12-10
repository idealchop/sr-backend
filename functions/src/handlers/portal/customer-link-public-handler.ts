import { Request, Response } from "express";
import { db } from "../../config/firebase-admin";
import { logger } from "../../services/observability/logging/logger";
import {
  CustomerLinkService,
  type ResolvedCustomerLink,
} from "../../services/customers/customer-link-service";
import type { Customer } from "../../services/customers/customer-service";
import {
  catalogKeyForProduct,
  listCustomerOrderProducts,
  serializeProduct,
  waterTypeIdForProduct,
} from "../../services/products/product-catalog";
import type { DeliveryProduct } from "../../services/products/product-types";
import type { Transaction } from "../../services/transactions/transaction-types";
import { getActiveAmountPaid } from "../../services/transactions/payment-status";
import {
  isUnpaidReceivableTransaction,
  outstandingBalanceDue,
} from "../../utils/unpaid-receivable";

/**
 * Public "My water" page behind a dedicated customer link (`/suki?k=<token>`).
 * Every read is a point get or a capped query scoped to the one customer.
 */

const RECENT_LIMIT = 20;
const STATEMENT_LIMIT = 300;
const UNPAID_LIMIT = 300;
const PENDING_LIMIT = 5;
const PENDING_SUBMISSION_LIMIT = 20;
const PRODUCT_LIMIT = 30;
const PAYMENT_ACCOUNT_LIMIT = 10;
const MAX_PERIOD_DAYS = 366;
const DEFAULT_PERIOD_DAYS = 90;
const DAY_MS = 24 * 60 * 60 * 1000;

type TxRow = Transaction & { id: string };

function toDate(v: unknown): Date | null {
  if (!v) return null;
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v;
  const anyV = v as { toDate?: () => Date; _seconds?: number; seconds?: number };
  if (typeof anyV.toDate === "function") return anyV.toDate();
  const secs = anyV._seconds ?? anyV.seconds;
  if (typeof secs === "number") return new Date(secs * 1000);
  if (typeof v === "string" || typeof v === "number") {
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  return null;
}

function txDate(tx: Transaction): Date | null {
  return toDate(tx.createdAt) || toDate(tx.scheduledAt);
}

function txGallons(tx: Transaction): number {
  return (tx.waterRefills || []).reduce(
    (sum, r) => sum + (Number(r.quantity) || 0),
    0,
  );
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function txCol(businessId: string) {
  return db.collection("businesses").doc(businessId).collection("transactions");
}

function isFailedPrecondition(e: unknown): boolean {
  const code = (e as { code?: unknown })?.code;
  return code === 9 || code === "failed-precondition" ||
    /FAILED_PRECONDITION|requires an index/i.test(String((e as Error)?.message || ""));
}

/**
 * Newest-first customer transactions, capped. Uses the customerId+createdAt
 * index; if the index is missing falls back to a capped unordered read.
 */
async function loadCustomerTransactions(
  businessId: string,
  customerId: string,
  opts: { limit: number; from?: Date; to?: Date },
): Promise<{ rows: TxRow[]; ordered: boolean }> {
  try {
    let q = txCol(businessId).where("customerId", "==", customerId);
    if (opts.from) q = q.where("createdAt", ">=", opts.from);
    if (opts.to) q = q.where("createdAt", "<", opts.to);
    const snap = await q.orderBy("createdAt", "desc").limit(opts.limit).get();
    return {
      rows: snap.docs.map((d) => ({ id: d.id, ...(d.data() as Transaction) })),
      ordered: true,
    };
  } catch (e) {
    if (!isFailedPrecondition(e)) throw e;
    logger.warn("customer link: customerId+createdAt index missing; capped fallback", {
      businessId,
    });
    const snap = await txCol(businessId)
      .where("customerId", "==", customerId)
      .limit(STATEMENT_LIMIT)
      .get();
    const rows = snap.docs
      .map((d) => ({ id: d.id, ...(d.data() as Transaction) }))
      .filter((tx) => {
        const d = txDate(tx);
        if (!d) return !opts.from;
        if (opts.from && d < opts.from) return false;
        if (opts.to && d >= opts.to) return false;
        return true;
      })
      .sort((a, b) => (txDate(b)?.getTime() ?? 0) - (txDate(a)?.getTime() ?? 0))
      .slice(0, opts.limit);
    return { rows, ordered: false };
  }
}

/** Unpaid / partial receivables (equality + in, no composite index needed). */
async function loadUnpaid(businessId: string, customerId: string): Promise<TxRow[]> {
  const snap = await txCol(businessId)
    .where("customerId", "==", customerId)
    .where("paymentStatus", "in", ["unpaid", "partial"])
    .limit(UNPAID_LIMIT)
    .get();
  return snap.docs
    .map((d) => ({ id: d.id, ...(d.data() as Transaction) }))
    .filter((tx) => isUnpaidReceivableTransaction(tx));
}

function customerUnitPrice(customer: Customer, product: DeliveryProduct): number {
  const pricing = customer.pricing || {};
  const keys = [product.id, waterTypeIdForProduct(product), catalogKeyForProduct(product)];
  for (const k of keys) {
    const v = Number(k ? pricing[k] : NaN);
    if (Number.isFinite(v) && v >= 0) return v;
  }
  return product.unitPrice;
}

function sendLinkError(res: Response, e: unknown, what: string) {
  const msg = (e as Error)?.message;
  if (msg === "INVALID_TOKEN") {
    return res.status(404).json({ error: "This link is no longer active. Ask your station for a new one." });
  }
  if (msg === "INACTIVE_CUSTOMER") {
    return res.status(403).json({ error: "This account is inactive. Please contact your station." });
  }
  logger.error(`customer link ${what} failed`, e);
  return res.status(500).json({ error: "Server error" });
}

function serializeUnpaid(tx: TxRow) {
  return {
    id: tx.id,
    referenceId: tx.referenceId,
    date: txDate(tx)?.toISOString() ?? null,
    gallons: txGallons(tx),
    amount: round2(Number(tx.totalAmount) || 0),
    due: round2(outstandingBalanceDue(tx)),
    deliveryStatus: tx.deliveryStatus,
    type: tx.type,
  };
}

const OPEN_STATUSES = new Set(["pending", "placed", "in-transit"]);

function paymentLabel(ps: string, open: boolean, due: number): string {
  if (ps === "paid" || ps === "n/a") return "paid";
  if (open) return "open";
  if (ps === "partial") return "partial";
  return due > 0 ? "unpaid" : "paid";
}

async function buildMe(link: ResolvedCustomerLink) {
  const { businessId, customerId, customer } = link;
  const [bizSnap, productSnap, paySnap, recent, unpaid, pendingSnap] =
    await Promise.all([
      db.collection("businesses").doc(businessId).get(),
      db.collection("businesses").doc(businessId).collection("products")
        .limit(PRODUCT_LIMIT).get(),
      db.collection("businesses").doc(businessId).collection("payment_info")
        .limit(PAYMENT_ACCOUNT_LIMIT).get(),
      loadCustomerTransactions(businessId, customerId, { limit: RECENT_LIMIT }),
      loadUnpaid(businessId, customerId),
      db.collection("businesses").doc(businessId).collection("raw_submissions")
        .where("customerId", "==", customerId)
        .where("status", "==", "pending_review")
        .limit(PENDING_SUBMISSION_LIMIT)
        .get(),
    ]);
  const biz = (bizSnap.data() || {}) as Record<string, any>;

  const products = listCustomerOrderProducts(
    productSnap.docs.map((d) => serializeProduct(d.id, d.data())),
  ).map((p) => ({
    id: p.id,
    name: catalogKeyForProduct(p),
    unitPrice: customerUnitPrice(customer, p),
    defaultForOrder: p.defaultForOrder === true,
  }));

  // Usual order: the most frequent (product, gallons) in recent deliveries.
  const deliveries = recent.rows.filter(
    (tx) => tx.type === "delivery" && txGallons(tx) > 0 &&
      !["cancelled", "failed"].includes(String(tx.deliveryStatus)),
  );
  const tally = new Map<string, { productKey: string; gallons: number; n: number }>();
  for (const tx of deliveries) {
    const main = (tx.waterRefills || [])[0];
    const productKey = String(main?.productId || main?.name || main?.waterTypeId || "");
    const gallons = txGallons(tx);
    const key = `${productKey}|${gallons}`;
    const cur = tally.get(key) || { productKey, gallons, n: 0 };
    cur.n += 1;
    tally.set(key, cur);
  }
  const best = [...tally.values()].sort((a, b) => b.n - a.n)[0];
  const preferred = String(customer.preferredWaterType || "").toLowerCase();
  const usualProduct =
    (best && products.find((p) =>
      p.id === best.productKey || p.name.toLowerCase() === best.productKey.toLowerCase())) ||
    (preferred && products.find((p) =>
      p.id.toLowerCase() === preferred || p.name.toLowerCase() === preferred)) ||
    products.find((p) => p.defaultForOrder) ||
    products[0] ||
    null;
  const usualGallons = best?.gallons || 1;

  const possession = Object.values(customer.possession || {})
    .filter((p) => (Number(p?.quantity) || 0) > 0)
    .slice(0, 10)
    .map((p) => ({ name: String(p.itemName || "Container"), quantity: Number(p.quantity) }));
  const policy = String(customer.containerPolicy || biz.containerDefaultPolicy || "unspecified");

  const pendingSubs = pendingSnap.docs.map(
    (d) => ({ id: d.id, ...d.data() }) as Record<string, any>,
  );
  // Orders with a payment the station still has to confirm.
  const paymentPendingIds = new Set(
    pendingSubs
      .filter((s) => s.submissionType === "PORTAL_PAY_BALANCE")
      .map((s) => String(s.payload?.targetTransactionId || ""))
      .filter(Boolean),
  );

  const balanceDue = round2(unpaid.reduce((s, tx) => s + outstandingBalanceDue(tx), 0));
  const unpaidSorted = unpaid
    .slice()
    .sort((a, b) => (txDate(a)?.getTime() ?? 0) - (txDate(b)?.getTime() ?? 0));

  const openOrders = [
    ...pendingSubs
      .filter((s) => s.submissionType === "PLACE_ORDER")
      .slice(0, PENDING_LIMIT)
      .map((s) => ({
        kind: "request" as const,
        id: s.id,
        referenceId: String(s.referenceId || ""),
        status: "waiting_for_station",
        date: (toDate(s.submittedAt) || toDate(s.metadata?.submittedAt))?.toISOString() ?? null,
        scheduledAt: typeof s.payload?.scheduledAt === "string" ? s.payload.scheduledAt : null,
        gallons: (s.payload?.refillItems || []).reduce(
          (n: number, r: { qty?: number }) => n + (Number(r?.qty) || 0), 0),
        amount: round2(Number(s.payload?.totalAmount) || 0),
      })),
    ...recent.rows
      .filter((tx) => OPEN_STATUSES.has(String(tx.deliveryStatus)) && tx.type === "delivery")
      .slice(0, PENDING_LIMIT)
      .map((tx) => ({
        kind: "order" as const,
        id: tx.id,
        referenceId: tx.referenceId,
        status: String(tx.deliveryStatus),
        date: txDate(tx)?.toISOString() ?? null,
        scheduledAt: toDate(tx.scheduledAt)?.toISOString() ?? null,
        gallons: txGallons(tx),
        amount: round2(Number(tx.totalAmount) || 0),
      })),
  ];

  return {
    businessId,
    customerId,
    customer: {
      firstName: String(customer.name || "Suki").trim().split(/\s+/)[0] || "Suki",
      name: customer.name || "",
      phone: customer.phone || "",
      address: customer.address || "",
      latitude: customer.latitude ?? null,
      longitude: customer.longitude ?? null,
      companyName: customer.companyName || "",
      sukiType: customer.type === "commercial" ? "commercial" : "personal",
    },
    station: {
      name: biz.businessName || biz.name || "Your water station",
      logo: typeof biz.logo === "string" ? biz.logo : null,
      phone: typeof biz.phone === "string" ? biz.phone : null,
    },
    container: { policy, possession },
    products,
    usual: usualProduct ?
      {
        productId: usualProduct.id,
        name: usualProduct.name,
        gallons: usualGallons,
        unitPrice: usualProduct.unitPrice,
      } :
      null,
    balanceDue,
    unpaid: unpaidSorted.slice(0, 20).map((tx) => ({
      ...serializeUnpaid(tx),
      paymentPending: paymentPendingIds.has(tx.id),
    })),
    paymentAccounts: paySnap.docs.map((d) => {
      const p = d.data();
      return {
        id: d.id,
        bankName: p.bankName || "",
        accountName: p.accountName || "",
        accountNumber: p.accountNumber || "",
        type: p.type || "bank_transfer",
        qrCode: p.qrCode || null,
      };
    }),
    openOrders,
  };
}

/** GET /public/customer-link/me?k=<token> */
export const getCustomerLinkMe = async (req: Request, res: Response) => {
  try {
    const link = await CustomerLinkService.resolve(req.query.k);
    res.set("Cache-Control", "no-store");
    return res.json({ data: await buildMe(link) });
  } catch (e) {
    return sendLinkError(res, e, "me");
  }
};

function parseDay(v: unknown): Date | null {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return null;
  // Manila calendar day start (UTC+8).
  const d = new Date(`${v}T00:00:00+08:00`);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** GET /public/customer-link/statement?k=<token>&from=YYYY-MM-DD&to=YYYY-MM-DD */
export const getCustomerLinkStatement = async (req: Request, res: Response) => {
  try {
    const link = await CustomerLinkService.resolve(req.query.k);
    const { businessId, customerId } = link;
    const toDay = parseDay(req.query.to);
    const to = toDay ? new Date(toDay.getTime() + DAY_MS) : new Date(Date.now() + DAY_MS);
    let from = parseDay(req.query.from) || new Date(to.getTime() - DEFAULT_PERIOD_DAYS * DAY_MS);
    if (from >= to) from = new Date(to.getTime() - DAY_MS);
    if (to.getTime() - from.getTime() > MAX_PERIOD_DAYS * DAY_MS) {
      from = new Date(to.getTime() - MAX_PERIOD_DAYS * DAY_MS);
    }

    const [{ rows, ordered }, unpaid] = await Promise.all([
      loadCustomerTransactions(businessId, customerId, { limit: STATEMENT_LIMIT, from, to }),
      loadUnpaid(businessId, customerId),
    ]);

    const opening = round2(
      unpaid
        .filter((tx) => {
          const d = txDate(tx);
          return d ? d < from : false;
        })
        .reduce((s, tx) => s + outstandingBalanceDue(tx), 0),
    );

    let running = opening;
    let billed = 0;
    let paid = 0;
    const lines = rows
      .filter((tx) => tx.type !== "expense" &&
        !["cancelled", "failed"].includes(String(tx.deliveryStatus)))
      .slice()
      .sort((a, b) => (txDate(a)?.getTime() ?? 0) - (txDate(b)?.getTime() ?? 0))
      .map((tx) => {
        const amount = round2(Number(tx.totalAmount) || 0);
        const paidAmt = round2(Math.min(amount, getActiveAmountPaid(tx)));
        const due = isUnpaidReceivableTransaction(tx) ? round2(outstandingBalanceDue(tx)) : 0;
        running = round2(running + due);
        billed += amount;
        paid += paidAmt;
        const ps = String(tx.paymentStatus || "").toLowerCase();
        const open = OPEN_STATUSES.has(String(tx.deliveryStatus));
        return {
          id: tx.id,
          referenceId: tx.referenceId,
          date: txDate(tx)?.toISOString() ?? null,
          type: tx.type,
          deliveryStatus: tx.deliveryStatus,
          gallons: txGallons(tx),
          amount,
          paid: paidAmt,
          due,
          payment: paymentLabel(ps, open, due),
          proofUrl: tx.deliveryProofUrl || tx.attachmentUrl || null,
          running,
        };
      });

    res.set("Cache-Control", "no-store");
    return res.json({
      data: {
        customer: { name: link.customer.name || "", address: link.customer.address || "" },
        period: {
          from: from.toISOString(),
          to: new Date(to.getTime() - 1).toISOString(),
        },
        openingBalance: opening,
        totals: {
          billed: round2(billed),
          paid: round2(paid),
          closingBalance: running,
          balanceDueNow: round2(unpaid.reduce((s, tx) => s + outstandingBalanceDue(tx), 0)),
        },
        lines,
        capped: rows.length >= STATEMENT_LIMIT,
        ordered,
      },
    });
  } catch (e) {
    return sendLinkError(res, e, "statement");
  }
};
