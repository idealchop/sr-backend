/**
 * Firestore-backed nonce store, idempotency store and audit sink for the River Bridge.
 * All docs carry `expireAt` so Firestore TTL policies purge them (see firestore.indexes.json).
 */
import type { Firestore } from "firebase-admin/firestore";
import { Timestamp } from "firebase-admin/firestore";
import { sha256Hex } from "./bridge-kit/canonical";
import { NONCE_TTL_MS, type NonceStore } from "./bridge-kit/nonce";
import type { IdempotencyStore, StoredResponse } from "./bridge-kit/idempotency";
import { RIVER_COLLECTIONS, RIVER_LIMITS } from "./river-config";
import { logger } from "../services/observability/logging/logger";

const ALREADY_EXISTS = 6;

function isAlreadyExists(e: unknown): boolean {
  const err = e as { code?: unknown; message?: unknown };
  return (
    err?.code === ALREADY_EXISTS ||
    err?.code === "already-exists" ||
    (typeof err?.message === "string" && /ALREADY_EXISTS/i.test(err.message))
  );
}

/** bridge-kit NonceStore backed by Firestore `create()` + `expireAt` (10 min TTL policy). */
export function createFirestoreNonceStore(db: Firestore): NonceStore {
  return {
    async claim(keyId, nonce, now) {
      const nowMs = now.getTime();
      const id = sha256Hex(`${keyId}\n${nonce.toLowerCase()}`);
      try {
        await db.collection(RIVER_COLLECTIONS.nonces).doc(id).create({
          keyId,
          createdAt: Timestamp.fromMillis(nowMs),
          expireAt: Timestamp.fromMillis(nowMs + NONCE_TTL_MS),
        });
        return "ok";
      } catch (e) {
        if (isAlreadyExists(e)) return "replay";
        throw e;
      }
    },
  };
}

/**
 * bridge-kit IdempotencyStore backed by Firestore (24 h TTL). First writer wins.
 * 5xx responses are not stored, so a retry after a server error runs again.
 */
export function createFirestoreIdempotencyStore(
  db: Firestore,
  now: () => number = Date.now,
): IdempotencyStore {
  const ref = (id: string) => db.collection(RIVER_COLLECTIONS.idempotency).doc(sha256Hex(id));
  return {
    async get(id) {
      const snap = await ref(id).get();
      const d = snap.data() as Record<string, unknown> | undefined;
      if (!d) return null;
      return {
        bodyHash: String(d.bodyHash),
        status: Number(d.status),
        contentType: String(d.contentType || "application/json"),
        body: String(d.body || ""),
      };
    },
    async create(id, value: StoredResponse) {
      if (value.status >= 500) return "created";
      try {
        await ref(id).create({
          ...value,
          createdAt: Timestamp.fromMillis(now()),
          expireAt: Timestamp.fromMillis(now() + RIVER_LIMITS.idempotencyTtlSeconds * 1000),
        });
        return "created";
      } catch (e) {
        if (isAlreadyExists(e)) return "exists";
        throw e;
      }
    },
  };
}

export type RiverAuditEntry = {
  requestId: string;
  direction: "inbound" | "webhook";
  method: string;
  path: string;
  result: "allowed" | "denied" | "error" | "delivered" | "failed";
  status: number;
  reasonCode: string;
  keyId?: string;
  callerEmail?: string;
  orderId?: string;
};

export interface RiverAuditSink {
  record(entry: RiverAuditEntry, nowMs: number): Promise<void>;
}

/** Never receives secrets, tokens, bodies or phone numbers (callers pass only these fields). */
export function createFirestoreAuditSink(db: Firestore): RiverAuditSink {
  return {
    async record(entry, nowMs) {
      const safe: RiverAuditEntry = {
        requestId: entry.requestId,
        direction: entry.direction,
        method: entry.method,
        path: entry.path.split("?")[0].slice(0, 200),
        result: entry.result,
        status: entry.status,
        reasonCode: entry.reasonCode,
        ...(entry.keyId ? { keyId: entry.keyId.slice(0, 80) } : {}),
        ...(entry.callerEmail ? { callerEmail: entry.callerEmail.slice(0, 200) } : {}),
        ...(entry.orderId ? { orderId: entry.orderId } : {}),
      };
      logger.info("river_bridge_audit", safe);
      try {
        await db.collection(RIVER_COLLECTIONS.audit).add({
          ...safe,
          at: Timestamp.fromMillis(nowMs),
          expireAt: Timestamp.fromMillis(nowMs + RIVER_LIMITS.auditTtlDays * 86400 * 1000),
        });
      } catch (e) {
        logger.warn("river_bridge_audit_write_failed", { requestId: entry.requestId });
      }
    },
  };
}
