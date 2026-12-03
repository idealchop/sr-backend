import crypto from "crypto";
import { db, FieldValue } from "../../config/firebase-admin";
import { logger } from "../observability/logging/logger";
import type { Customer } from "./customer-service";

/**
 * Dedicated per-customer order link ("My water" page).
 *
 * - Token: 32 random bytes, base64url (43 chars). Unguessable.
 * - Customer doc keeps only `customerLink.hash` (sha256 hex) — staff clients
 *   that read the customer doc never see the token.
 * - Server-only lookup doc `customer_links/{hash}` maps the token hash to
 *   `{businessId, customerId}` (O(1) get, no scans). It also keeps the token so
 *   the station can copy the same link again. Firestore rules deny clients on
 *   this top-level collection (default deny); only the Admin SDK reads it.
 * - Regenerate = revoke the old hash + issue a new token. Revoke = old hash stops
 *   working immediately.
 */
export const CUSTOMER_LINKS_COLLECTION = "customer_links";

const TOKEN_RE = /^[A-Za-z0-9_-]{40,64}$/;

export type CustomerLinkRecord = {
  businessId: string;
  customerId: string;
  token: string;
  status: "active" | "revoked";
  createdAt: string;
  createdBy?: string;
  revokedAt?: string;
};

export type CustomerLinkSummary = {
  active: boolean;
  token?: string;
  createdAt?: string;
};

export type ResolvedCustomerLink = {
  businessId: string;
  customerId: string;
  customer: Customer;
};

export function hashCustomerLinkToken(token: string): string {
  return crypto.createHash("sha256").update(token, "utf8").digest("hex");
}

export function isCustomerLinkTokenShape(token: unknown): token is string {
  return typeof token === "string" && TOKEN_RE.test(token);
}

/** True when `token` is this customer's active link token. */
export function customerLinkMatches(
  customer: Pick<Customer, "customerLink"> | null | undefined,
  token: string,
): boolean {
  const hash = customer?.customerLink?.hash;
  if (!hash || !isCustomerLinkTokenShape(token)) return false;
  const a = Buffer.from(hashCustomerLinkToken(token), "hex");
  const b = Buffer.from(String(hash), "hex");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function customerRef(businessId: string, customerId: string) {
  return db
    .collection("businesses")
    .doc(businessId)
    .collection("customers")
    .doc(customerId);
}

function linkRef(hash: string) {
  return db.collection(CUSTOMER_LINKS_COLLECTION).doc(hash);
}

export class CustomerLinkService {
  /** Station: read the current link (token included so staff can copy it). */
  static async get(
    businessId: string,
    customerId: string,
  ): Promise<CustomerLinkSummary> {
    const snap = await customerRef(businessId, customerId).get();
    if (!snap.exists) throw new Error("NOT_FOUND");
    const hash = (snap.data() as Customer).customerLink?.hash;
    if (!hash) return { active: false };
    const linkSnap = await linkRef(hash).get();
    const rec = linkSnap.data() as CustomerLinkRecord | undefined;
    if (
      !rec ||
      rec.status !== "active" ||
      rec.businessId !== businessId ||
      rec.customerId !== customerId
    ) {
      return { active: false };
    }
    return { active: true, token: rec.token, createdAt: rec.createdAt };
  }

  /** Station: create a link, or regenerate (old link stops working). */
  static async issue(
    businessId: string,
    customerId: string,
    actorUid?: string,
  ): Promise<CustomerLinkSummary> {
    const token = crypto.randomBytes(32).toString("base64url");
    const hash = hashCustomerLinkToken(token);
    const now = new Date().toISOString();
    const cRef = customerRef(businessId, customerId);

    await db.runTransaction(async (tx) => {
      const snap = await tx.get(cRef);
      if (!snap.exists) throw new Error("NOT_FOUND");
      const oldHash = (snap.data() as Customer).customerLink?.hash;
      if (oldHash) {
        tx.set(
          linkRef(oldHash),
          { status: "revoked", revokedAt: now, token: FieldValue.delete() },
          { merge: true },
        );
      }
      const rec: CustomerLinkRecord = {
        businessId,
        customerId,
        token,
        status: "active",
        createdAt: now,
        ...(actorUid ? { createdBy: actorUid } : {}),
      };
      tx.set(linkRef(hash), rec);
      tx.update(cRef, {
        customerLink: { hash, createdAt: now },
        updatedAt: FieldValue.serverTimestamp(),
      });
    });

    logger.info("Customer link issued", { businessId, customerId });
    return { active: true, token, createdAt: now };
  }

  /** Station: turn the link off. */
  static async revoke(businessId: string, customerId: string): Promise<void> {
    const cRef = customerRef(businessId, customerId);
    const now = new Date().toISOString();
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(cRef);
      if (!snap.exists) throw new Error("NOT_FOUND");
      const oldHash = (snap.data() as Customer).customerLink?.hash;
      if (oldHash) {
        tx.set(
          linkRef(oldHash),
          { status: "revoked", revokedAt: now, token: FieldValue.delete() },
          { merge: true },
        );
      }
      tx.update(cRef, {
        customerLink: FieldValue.delete(),
        updatedAt: FieldValue.serverTimestamp(),
      });
    });
    logger.info("Customer link revoked", { businessId, customerId });
  }

  /**
   * Public: token → customer. Two point reads (lookup doc + customer doc).
   * Throws INVALID_TOKEN / INACTIVE_CUSTOMER.
   */
  static async resolve(token: unknown): Promise<ResolvedCustomerLink> {
    if (!isCustomerLinkTokenShape(token)) throw new Error("INVALID_TOKEN");
    const hash = hashCustomerLinkToken(token);
    const linkSnap = await linkRef(hash).get();
    const rec = linkSnap.data() as CustomerLinkRecord | undefined;
    if (!rec || rec.status !== "active" || !rec.businessId || !rec.customerId) {
      throw new Error("INVALID_TOKEN");
    }
    const snap = await customerRef(rec.businessId, rec.customerId).get();
    if (!snap.exists) throw new Error("INVALID_TOKEN");
    const customer = { id: snap.id, ...snap.data() } as Customer;
    if (customer.customerLink?.hash !== hash) throw new Error("INVALID_TOKEN");
    if (customer.status === "inactive") throw new Error("INACTIVE_CUSTOMER");
    return {
      businessId: rec.businessId,
      customerId: rec.customerId,
      customer,
    };
  }
}
