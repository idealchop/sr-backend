/**
 * Volume loads ("Add record by volume"): a rider leaves with N containers and no
 * customer yet. Gallons are assigned to customers later (each assignment is a
 * normal delivery transaction tagged with `volumeLoadId`) or logged back as
 * returns.
 *
 * Invariants (no double counting):
 * - The load itself never touches revenue, inventory stock or customer possession.
 *   Those effects only happen on the child delivery via `addTransaction`.
 * - Returns never touch stock (stock was never deducted for unassigned gallons).
 * - Per product: assignedQty + returnedQty <= loadedQty (checked inside a
 *   Firestore transaction).
 */
import { db } from "../../config/firebase-admin";
import { logger } from "../observability/logging/logger";
import { addTransaction as addTransactionFn } from "./add-transaction";
import type {
  AddTransactionResult,
  Transaction,
  TransactionRefill,
} from "./transaction-types";

export const VOLUME_LOADS_COLLECTION = "volume_loads";
export const VOLUME_LOAD_LIST_DEFAULT_LIMIT = 50;
export const VOLUME_LOAD_LIST_MAX_LIMIT = 200;
const MAX_LINES = 20;
const MAX_QTY_PER_LINE = 10000;
const MAX_TEXT = 200;

export type VolumeLoadStatus = "active" | "completed" | "cancelled";

export interface VolumeLoadItem {
  waterTypeId: string;
  productId?: string;
  name: string;
  unitPrice: number;
  loadedQty: number;
  assignedQty: number;
  returnedQty: number;
}

export interface VolumeLoadReturnLog {
  id: string;
  returnedAt: string;
  loggedByUid?: string;
  loggedByName?: string;
  items: Array<{ waterTypeId: string; name: string; qty: number }>;
  totalReturned: number;
  reason?: string;
  notes?: string;
}

export interface VolumeLoadAssignment {
  id: string;
  transactionId: string;
  customerId: string;
  customerName: string;
  items: Array<{ waterTypeId: string; name: string; qty: number }>;
  totalQty: number;
  totalAmount: number;
  assignedAt: string;
}

export interface VolumeLoad {
  id: string;
  businessId: string;
  referenceId: string;
  label?: string;
  /** By area: the customer group (area) for this load (uiConfig.customerGroups[].id). */
  areaId?: string;
  areaName?: string;
  riderId?: string;
  riderName?: string;
  notes?: string;
  scheduledAt: string;
  createdAt: string;
  updatedAt: string;
  createdByUid?: string;
  createdByName?: string;
  items: VolumeLoadItem[];
  totalLoaded: number;
  totalAssigned: number;
  totalReturned: number;
  totalRemaining: number;
  status: VolumeLoadStatus;
  returnLogs: VolumeLoadReturnLog[];
  assignments: VolumeLoadAssignment[];
  assignedTransactionIds: string[];
  /** Assignment ids reserved (idempotency for retried assign calls). */
  reservedAssignmentIds: string[];
}

export class VolumeLoadError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "VolumeLoadError";
  }
}

type Actor = { uid?: string; name?: string };

function loadsCol(businessId: string) {
  return db
    .collection("businesses")
    .doc(businessId)
    .collection(VOLUME_LOADS_COLLECTION);
}

function cleanText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const t = value.trim().slice(0, MAX_TEXT);
  return t || undefined;
}

function toQty(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return NaN;
  return Math.floor(n);
}

function toIso(value: unknown, fallback: Date): string {
  if (typeof value === "string" || value instanceof Date) {
    const d = new Date(value);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  return fallback.toISOString();
}

function parseIso(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

function randomId(prefix: string): string {
  return `${prefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
}

function withoutUndefined<T extends Record<string, unknown>>(obj: T): T {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) if (v !== undefined) out[k] = v;
  return out as T;
}

/** Recomputes totals + status from item counters. */
export function summarizeVolumeLoadItems(
  items: VolumeLoadItem[],
  currentStatus?: VolumeLoadStatus,
): Pick<
  VolumeLoad,
  "totalLoaded" | "totalAssigned" | "totalReturned" | "totalRemaining" | "status"
> {
  let totalLoaded = 0;
  let totalAssigned = 0;
  let totalReturned = 0;
  for (const it of items) {
    totalLoaded += it.loadedQty;
    totalAssigned += it.assignedQty;
    totalReturned += it.returnedQty;
  }
  const totalRemaining = Math.max(0, totalLoaded - totalAssigned - totalReturned);
  const status: VolumeLoadStatus =
    currentStatus === "cancelled" ?
      "cancelled" :
      totalRemaining === 0 ?
        "completed" :
        "active";
  return { totalLoaded, totalAssigned, totalReturned, totalRemaining, status };
}

export function remainingForItem(item: VolumeLoadItem): number {
  return Math.max(0, item.loadedQty - item.assignedQty - item.returnedQty);
}

/** Validates + merges requested qty lines against the load (by waterTypeId). */
function requestLines(
  load: VolumeLoad,
  raw: unknown,
  what: "assign" | "return",
): Map<string, number> {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new VolumeLoadError(400, "INVALID_ITEMS", "Pick at least one product.");
  }
  const map = new Map<string, number>();
  for (const line of raw as Array<Record<string, unknown>>) {
    const id = cleanText(line?.waterTypeId);
    const qty = toQty(line?.qty);
    if (!id || Number.isNaN(qty)) {
      throw new VolumeLoadError(400, "INVALID_ITEMS", "Invalid product quantity.");
    }
    if (qty === 0) continue;
    if (!load.items.some((it) => it.waterTypeId === id)) {
      throw new VolumeLoadError(400, "UNKNOWN_PRODUCT", `${id} is not on this load.`);
    }
    map.set(id, (map.get(id) ?? 0) + qty);
  }
  if (map.size === 0) {
    throw new VolumeLoadError(400, "INVALID_ITEMS", "Pick at least one product.");
  }
  for (const [id, qty] of map) {
    const item = load.items.find((it) => it.waterTypeId === id);
    if (!item) continue;
    const left = remainingForItem(item);
    if (qty > left) {
      throw new VolumeLoadError(
        409,
        what === "assign" ? "OVER_ASSIGN" : "OVER_RETURN",
        `Only ${left} ${item.name} left on this load.`,
      );
    }
  }
  return map;
}

function assertActive(load: VolumeLoad) {
  if (load.status === "cancelled") {
    throw new VolumeLoadError(409, "LOAD_CANCELLED", "This load was cancelled.");
  }
  if (load.totalRemaining <= 0) {
    throw new VolumeLoadError(409, "LOAD_COMPLETED", "Nothing left on this load.");
  }
}

export function normalizeVolumeLoadItems(raw: unknown): VolumeLoadItem[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new VolumeLoadError(400, "INVALID_ITEMS", "Add at least one product.");
  }
  if (raw.length > MAX_LINES) {
    throw new VolumeLoadError(400, "INVALID_ITEMS", "Too many products.");
  }
  const byId = new Map<string, VolumeLoadItem>();
  for (const line of raw as Array<Record<string, unknown>>) {
    const name = cleanText(line?.name);
    const waterTypeId =
      cleanText(line?.waterTypeId) ??
      (name ? name.toLowerCase().replace(/\s+/g, "_") : undefined);
    const qty = toQty(line?.loadedQty ?? line?.qty ?? line?.quantity);
    const unitPrice = Number(line?.unitPrice ?? 0);
    if (!waterTypeId || !name) {
      throw new VolumeLoadError(400, "INVALID_ITEMS", "Product name is required.");
    }
    if (Number.isNaN(qty) || qty <= 0 || qty > MAX_QTY_PER_LINE) {
      throw new VolumeLoadError(400, "INVALID_ITEMS", `Invalid quantity for ${name}.`);
    }
    if (!Number.isFinite(unitPrice) || unitPrice < 0) {
      throw new VolumeLoadError(400, "INVALID_ITEMS", `Invalid price for ${name}.`);
    }
    const existing = byId.get(waterTypeId);
    if (existing) {
      existing.loadedQty += qty;
      continue;
    }
    byId.set(
      waterTypeId,
      withoutUndefined({
        waterTypeId,
        productId: cleanText(line?.productId),
        name,
        unitPrice,
        loadedQty: qty,
        assignedQty: 0,
        returnedQty: 0,
      }),
    );
  }
  return [...byId.values()];
}

function fromSnap(id: string, data: Record<string, unknown> | undefined): VolumeLoad {
  const d = (data ?? {}) as Partial<VolumeLoad>;
  return {
    ...(d as VolumeLoad),
    id,
    items: Array.isArray(d.items) ? d.items : [],
    returnLogs: Array.isArray(d.returnLogs) ? d.returnLogs : [],
    assignments: Array.isArray(d.assignments) ? d.assignments : [],
    assignedTransactionIds: Array.isArray(d.assignedTransactionIds) ?
      d.assignedTransactionIds :
      [],
    reservedAssignmentIds: Array.isArray(d.reservedAssignmentIds) ?
      d.reservedAssignmentIds :
      [],
  };
}

export async function createVolumeLoad(
  businessId: string,
  input: Record<string, unknown>,
  actor: Actor = {},
): Promise<VolumeLoad> {
  const items = normalizeVolumeLoadItems(input?.items);
  const now = new Date();
  const ref = loadsCol(businessId).doc();
  const datePart = now.toISOString().slice(2, 10).replace(/-/g, "");
  const rand = Math.random().toString(36).substring(2, 6).toUpperCase();
  const load: Omit<VolumeLoad, "id"> = withoutUndefined({
    businessId,
    referenceId: `VL-${datePart}-${rand}`,
    label: cleanText(input?.label),
    areaId: cleanText(input?.areaId),
    areaName: cleanText(input?.areaName),
    riderId: cleanText(input?.riderId),
    riderName: cleanText(input?.riderName),
    notes: cleanText(input?.notes),
    scheduledAt: toIso(input?.scheduledAt, now),
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
    createdByUid: actor.uid,
    createdByName: cleanText(actor.name),
    items,
    ...summarizeVolumeLoadItems(items),
    returnLogs: [],
    assignments: [],
    assignedTransactionIds: [],
    reservedAssignmentIds: [],
  });
  await ref.set(load);
  return { id: ref.id, ...load };
}

export async function listVolumeLoads(
  businessId: string,
  options: {
    limit?: number;
    status?: string;
    startDate?: string;
    endDate?: string;
  } = {},
): Promise<VolumeLoad[]> {
  const limit = Math.max(
    1,
    Math.min(
      Number.isFinite(options.limit) ? Number(options.limit) : VOLUME_LOAD_LIST_DEFAULT_LIMIT,
      VOLUME_LOAD_LIST_MAX_LIMIT,
    ),
  );
  let query: FirebaseFirestore.Query = loadsCol(businessId);
  if (
    options.status === "active" ||
    options.status === "completed" ||
    options.status === "cancelled"
  ) {
    query = query.where("status", "==", options.status);
  }
  const start = parseIso(options.startDate);
  const end = parseIso(options.endDate);
  if (start) query = query.where("scheduledAt", ">=", start);
  if (end) query = query.where("scheduledAt", "<=", end);
  query = query.orderBy("scheduledAt", "desc");
  const snap = await query.limit(limit).get();
  return snap.docs.map((doc) => fromSnap(doc.id, doc.data()));
}

export async function getVolumeLoad(
  businessId: string,
  loadId: string,
): Promise<VolumeLoad | null> {
  const snap = await loadsCol(businessId).doc(loadId).get();
  return snap.exists ? fromSnap(snap.id, snap.data()) : null;
}

async function mutateLoad<T>(
  businessId: string,
  loadId: string,
  fn: (load: VolumeLoad) => { patch: Partial<VolumeLoad>; result: T } | null,
): Promise<{ load: VolumeLoad; result: T | null }> {
  const ref = loadsCol(businessId).doc(loadId);
  return db.runTransaction(async (t) => {
    const snap = await t.get(ref);
    if (!snap.exists) {
      throw new VolumeLoadError(404, "NOT_FOUND", "Volume load not found.");
    }
    const load = fromSnap(snap.id, snap.data());
    const out = fn(load);
    if (!out) return { load, result: null };
    const patch = { ...out.patch, updatedAt: new Date().toISOString() };
    t.update(ref, patch as Record<string, unknown>);
    return { load: { ...load, ...patch }, result: out.result };
  });
}

export type AssignVolumeLoadInput = {
  customerId?: unknown;
  customerName?: unknown;
  items?: unknown;
  /** Optional per-product unit price override (special price): { [waterTypeId]: price }. */
  unitPrices?: unknown;
  /** Optional refill-bonus free gallons per product: { [waterTypeId]: freeQty }. */
  freeQty?: unknown;
  amountPaid?: unknown;
  paymentMethod?: unknown;
  deliveryStatus?: unknown;
  notes?: unknown;
  clientMutationId?: unknown;
};

type AddTxFn = (
  businessId: string,
  tx: Partial<Transaction>,
  userId?: string,
  userName?: string,
) => Promise<AddTransactionResult>;

const PAY_METHODS = new Set(["cash", "digital_wallet", "bank_transfer", "other"]);

/**
 * Assign part of the load to one customer: reserve qty on the load (guarded),
 * then create a real delivery transaction (stock, possession, balance work as
 * normal), then link it. Releases the reservation if the delivery fails.
 */
export async function assignFromVolumeLoad(
  businessId: string,
  loadId: string,
  input: AssignVolumeLoadInput,
  actor: Actor = {},
  deps: { addTransaction?: AddTxFn } = {},
): Promise<{ load: VolumeLoad; transaction: Transaction }> {
  const addTx = deps.addTransaction ?? addTransactionFn;
  const customerId = cleanText(input.customerId);
  if (!customerId) {
    throw new VolumeLoadError(400, "CUSTOMER_REQUIRED", "Pick a customer.");
  }
  const assignmentId =
    (cleanText(input.clientMutationId) ?? randomId("as")).replace(/[^A-Za-z0-9_-]/g, "");

  let lines = new Map<string, number>();
  const reserve = await mutateLoad(businessId, loadId, (load) => {
    if (load.reservedAssignmentIds.includes(assignmentId)) {
      // Retried call: reservation already held; rebuild lines from the request.
      lines = requestLinesNoCap(load, input.items);
      return null;
    }
    assertActive(load);
    lines = requestLines(load, input.items, "assign");
    const items = load.items.map((it) =>
      lines.has(it.waterTypeId) ?
        { ...it, assignedQty: it.assignedQty + (lines.get(it.waterTypeId) ?? 0) } :
        it,
    );
    return {
      patch: {
        items,
        ...summarizeVolumeLoadItems(items, load.status),
        reservedAssignmentIds: [...load.reservedAssignmentIds, assignmentId],
      },
      result: true,
    };
  });
  const load = reserve.load;

  const unitPrices = (input.unitPrices ?? {}) as Record<string, unknown>;
  const freeQty = (input.freeQty ?? {}) as Record<string, unknown>;
  const waterRefills: TransactionRefill[] = [];
  for (const it of load.items) {
    const qty = lines.get(it.waterTypeId) ?? 0;
    if (qty <= 0) continue;
    const override = Number(unitPrices[it.waterTypeId]);
    const unitPrice = Number.isFinite(override) && override >= 0 ? override : it.unitPrice;
    const free = Math.min(qty, Math.max(0, toQty(freeQty[it.waterTypeId]) || 0));
    const paidQuantity = qty - free;
    waterRefills.push(withoutUndefined({
      waterTypeId: it.waterTypeId,
      ...(it.productId ? { productId: it.productId } : {}),
      name: it.name,
      quantity: qty,
      paidQuantity,
      unitPrice,
      subtotal: paidQuantity * unitPrice,
    }));
  }
  const totalAmount = waterRefills.reduce((s, l) => s + l.subtotal, 0);
  const paidRaw = Number(input.amountPaid);
  const amountPaid = Number.isFinite(paidRaw) ?
    Math.max(0, Math.min(paidRaw, totalAmount)) :
    0;
  // Gallons are already on the truck and handed over: a volume-load assignment is
  // always a delivered stop. Only payment is updated afterwards.
  const deliveryStatus: Transaction["deliveryStatus"] = "delivered";
  // Same values Record order saves: a built-in method or a station payment account id.
  const rawMethod = cleanText(input.paymentMethod);
  const paymentMethod = (
    rawMethod && (PAY_METHODS.has(rawMethod) || /^[A-Za-z0-9_-]{1,64}$/.test(rawMethod)) ?
      rawMethod :
      "cash"
  ) as Transaction["paymentMethod"];

  let transaction: Transaction;
  try {
    const res = await addTx(
      businessId,
      withoutUndefined({
        type: "delivery" as const,
        customerId,
        customerName: cleanText(input.customerName) ?? "Unknown",
        waterRefills,
        totalAmount,
        amountPaid,
        paymentMethod,
        deliveryStatus,
        riderId: load.riderId,
        notes: cleanText(input.notes),
        scheduledAt: new Date().toISOString(),
        volumeLoadId: loadId,
        clientMutationId: `vl_${loadId}_${assignmentId}`,
      }),
      actor.uid,
      actor.name,
    );
    transaction = res.transaction;
  } catch (error) {
    if (reserve.result) {
      await releaseReservation(businessId, loadId, assignmentId, lines).catch((e) =>
        logger.error("Volume load: failed to release reservation", e),
      );
    }
    throw error;
  }

  const txId = String(transaction.id ?? "");
  const totalQty = [...lines.values()].reduce((s, n) => s + n, 0);
  const linked = await mutateLoad(businessId, loadId, (cur) => {
    if (cur.assignedTransactionIds.includes(txId)) return null;
    const assignment: VolumeLoadAssignment = {
      id: assignmentId,
      transactionId: txId,
      customerId,
      customerName: transaction.customerName || "Unknown",
      items: cur.items
        .filter((it) => (lines.get(it.waterTypeId) ?? 0) > 0)
        .map((it) => ({
          waterTypeId: it.waterTypeId,
          name: it.name,
          qty: lines.get(it.waterTypeId) ?? 0,
        })),
      totalQty,
      totalAmount: Number(transaction.totalAmount ?? totalAmount),
      assignedAt: new Date().toISOString(),
    };
    return {
      patch: {
        assignedTransactionIds: [...cur.assignedTransactionIds, txId],
        assignments: [...cur.assignments, assignment],
      },
      result: true,
    };
  });
  return { load: linked.load, transaction };
}

function requestLinesNoCap(load: VolumeLoad, raw: unknown): Map<string, number> {
  const map = new Map<string, number>();
  if (!Array.isArray(raw)) return map;
  for (const line of raw as Array<Record<string, unknown>>) {
    const id = cleanText(line?.waterTypeId);
    const qty = toQty(line?.qty);
    if (!id || Number.isNaN(qty) || qty <= 0) continue;
    if (!load.items.some((it) => it.waterTypeId === id)) continue;
    map.set(id, (map.get(id) ?? 0) + qty);
  }
  return map;
}

async function releaseReservation(
  businessId: string,
  loadId: string,
  assignmentId: string,
  lines: Map<string, number>,
) {
  await mutateLoad(businessId, loadId, (load) => {
    if (!load.reservedAssignmentIds.includes(assignmentId)) return null;
    const items = load.items.map((it) =>
      lines.has(it.waterTypeId) ?
        {
          ...it,
          assignedQty: Math.max(0, it.assignedQty - (lines.get(it.waterTypeId) ?? 0)),
        } :
        it,
    );
    return {
      patch: {
        items,
        ...summarizeVolumeLoadItems(items, load.status),
        reservedAssignmentIds: load.reservedAssignmentIds.filter((id) => id !== assignmentId),
      },
      result: true,
    };
  });
}

/**
 * Child delivery deleted: give its gallons back to the load so they can be
 * re-assigned or returned. Best-effort (never blocks the delete).
 */
export async function releaseVolumeLoadTransaction(
  businessId: string,
  loadId: string,
  transactionId: string,
): Promise<void> {
  await mutateLoad(businessId, loadId, (load) => {
    const assignment = load.assignments.find((a) => a.transactionId === transactionId);
    if (!assignment) return null;
    const qtyById = new Map(assignment.items.map((i) => [i.waterTypeId, i.qty]));
    const items = load.items.map((it) =>
      qtyById.has(it.waterTypeId) ?
        { ...it, assignedQty: Math.max(0, it.assignedQty - (qtyById.get(it.waterTypeId) ?? 0)) } :
        it,
    );
    return {
      patch: {
        items,
        ...summarizeVolumeLoadItems(items, load.status),
        assignments: load.assignments.filter((a) => a.transactionId !== transactionId),
        assignedTransactionIds: load.assignedTransactionIds.filter((id) => id !== transactionId),
        reservedAssignmentIds: load.reservedAssignmentIds.filter((id) => id !== assignment.id),
      },
      result: true,
    };
  });
}

/** Log containers that came back undelivered. Stock is untouched (never deducted). */
export async function logVolumeLoadReturn(
  businessId: string,
  loadId: string,
  input: { items?: unknown; reason?: unknown; notes?: unknown },
  actor: Actor = {},
): Promise<VolumeLoad> {
  const { load } = await mutateLoad(businessId, loadId, (cur) => {
    assertActive(cur);
    const lines = requestLines(cur, input.items, "return");
    const items = cur.items.map((it) =>
      lines.has(it.waterTypeId) ?
        { ...it, returnedQty: it.returnedQty + (lines.get(it.waterTypeId) ?? 0) } :
        it,
    );
    const log: VolumeLoadReturnLog = withoutUndefined({
      id: randomId("rt"),
      returnedAt: new Date().toISOString(),
      loggedByUid: actor.uid,
      loggedByName: cleanText(actor.name),
      items: cur.items
        .filter((it) => lines.has(it.waterTypeId))
        .map((it) => ({
          waterTypeId: it.waterTypeId,
          name: it.name,
          qty: lines.get(it.waterTypeId) ?? 0,
        })),
      totalReturned: [...lines.values()].reduce((s, n) => s + n, 0),
      reason: cleanText(input.reason),
      notes: cleanText(input.notes),
    });
    return {
      patch: {
        items,
        ...summarizeVolumeLoadItems(items, cur.status),
        returnLogs: [...cur.returnLogs, log],
      },
      result: true,
    };
  });
  return load;
}

/** Cancel a load that has no customer assignments yet. */
export async function cancelVolumeLoad(
  businessId: string,
  loadId: string,
): Promise<VolumeLoad> {
  const { load } = await mutateLoad(businessId, loadId, (cur) => {
    if (cur.status === "cancelled") return null;
    if (cur.totalAssigned > 0) {
      throw new VolumeLoadError(
        409,
        "HAS_ASSIGNMENTS",
        "Log the rest as returned instead.",
      );
    }
    return { patch: { status: "cancelled" as const }, result: true };
  });
  return load;
}
