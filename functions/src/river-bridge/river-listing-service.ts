/** Fields that put a brand-new station on River Mobile (ON by default), with the geohash when it already has a pin. */
export function defaultRiverListing(data: Record<string, unknown>): Record<string, unknown> {
  const p = pin(data);
  return { listed: true, ...(p ? { geohash: encodeGeohash(p.lat, p.lng, RIVER_GEOHASH_PRECISION) } : {}) };
}

/**
 * Keeps riverMobile.geohash in step with the station pin after a profile save, so a station that is
 * listed by default (or was listed before) is found by near-me once it has a pin. Never changes
 * riverMobile.listed, so an owner who turned River Partner off stays off.
 */
export async function syncRiverGeohash(db: Firestore, businessId: string): Promise<void> {
  const ref = db.collection("businesses").doc(businessId);
  const snap = await ref.get();
  if (!snap.exists) return;
  const data = (snap.data() || {}) as Record<string, unknown>;
  const rm = (data.riverMobile || {}) as Record<string, unknown>;
  if (rm.listed === false) return;
  const p = pin(data);
  if (!p) return;
  const geohash = encodeGeohash(p.lat, p.lng, RIVER_GEOHASH_PRECISION);
  if (rm.geohash === geohash && rm.listed === true) return;
  await ref.update({ "riverMobile.geohash": geohash, ...(rm.listed === undefined ? { "riverMobile.listed": true } : {}) });
}

/**
 * Owner switch "List on River Mobile". Listing needs the station's map pin and address
 * (the same rule `listedShopSummary` applies); the geohash is written from the pin so the
 * near-me search (riverMobile.listed + riverMobile.geohash index) can find the station.
 */
import type { Firestore } from "firebase-admin/firestore";
import { FieldValue } from "firebase-admin/firestore";
import { encodeGeohash } from "./river-geo";
import { address, pin } from "./river-shops-service";

export type RiverListingMissing = "map_pin" | "address";

export type RiverListingState = {
  listed: boolean;
  canList: boolean;
  missing: RiverListingMissing[];
};

export const RIVER_GEOHASH_PRECISION = 9;

export function riverListingState(biz: Record<string, unknown> | undefined): RiverListingState {
  const data = biz ?? {};
  const rm = (data.riverMobile || {}) as Record<string, unknown>;
  const missing: RiverListingMissing[] = [];
  if (!pin(data)) missing.push("map_pin");
  if (!address(data)) missing.push("address");
  const canList = missing.length === 0;
  // River Partner is ON by default: a station that never saved the switch reads as listed.
  // Only an explicit riverMobile.listed == false (owner turned it off) hides it.
  return { listed: rm.listed !== false && canList, canList, missing };
}

export class RiverListingError extends Error {
  constructor(public readonly code: "NOT_FOUND" | "MISSING_MAP_PIN" | "MISSING_ADDRESS") {
    super(code);
  }
}

export async function setRiverListing(
  db: Firestore,
  businessId: string,
  listed: boolean,
  uid: string,
): Promise<RiverListingState> {
  const ref = db.collection("businesses").doc(businessId);
  const snap = await ref.get();
  if (!snap.exists) throw new RiverListingError("NOT_FOUND");
  const data = (snap.data() || {}) as Record<string, unknown>;
  if (!listed) {
    await ref.update({
      "riverMobile.listed": false,
      "riverMobile.updatedAt": FieldValue.serverTimestamp(),
      "riverMobile.updatedBy": uid,
    });
    const riverMobile = { ...(data.riverMobile as object), listed: false };
    return riverListingState({ ...data, riverMobile });
  }
  const p = pin(data);
  if (!p) throw new RiverListingError("MISSING_MAP_PIN");
  if (!address(data)) throw new RiverListingError("MISSING_ADDRESS");
  const geohash = encodeGeohash(p.lat, p.lng, RIVER_GEOHASH_PRECISION);
  await ref.update({
    "riverMobile.listed": true,
    "riverMobile.geohash": geohash,
    "riverMobile.updatedAt": FieldValue.serverTimestamp(),
    "riverMobile.updatedBy": uid,
  });
  return riverListingState({ ...data, riverMobile: { listed: true, geohash } });
}
