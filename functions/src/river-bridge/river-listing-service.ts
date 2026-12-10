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
  return { listed: rm.listed === true && canList, canList, missing };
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
