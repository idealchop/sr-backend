/**
 * Listed stations for River Mobile. A station is listed only when the owner opted in
 * (`riverMobile.listed == true`), it has a `riverMobile.geohash` (written with the map pin),
 * an address and a pin, and the workspace is not deactivated.
 *
 * Near-me: 3x3 geohash cells, each `where(listed)==true orderBy(geohash) startAt/endAt limit(25)`
 * (composite index businesses: riverMobile.listed ASC, riverMobile.geohash ASC). At most
 * 9 x 25 = 225 docs per call; filtered by haversine, sorted by distance.
 */
import type { Firestore } from "firebase-admin/firestore";
import { serializeProduct } from "../services/products/product-catalog";
import type { DeliveryProduct } from "../services/products/product-types";
import {
  geohashNeighborhood,
  geohashPrecisionForRadiusKm,
  haversineKm,
} from "./river-geo";
import { RiverHttpError } from "./river-problem";
import { shopWaterQuality, type RiverWaterQuality } from "./river-water-quality";

export const SHOPS_LIMITS = {
  defaultRadiusKm: 5,
  maxRadiusKm: 200,
  defaultLimit: 20,
  maxLimit: 50,
  perCellLimit: 25,
  maxCatalogProducts: 100,
  maxContainers: 10,
} as const;

/** openapi `Shop`. */
export type RiverShop = {
  id: string;
  name: string;
  address: string;
  area?: string;
  /** Absent for a directly linked station that has no map pin yet. */
  location?: { lat: number; lng: number; formattedAddress: string };
  photos: string[];
  plan?: string;
  phone?: string;
  distanceKm?: number;
  waterQuality?: RiverWaterQuality | null;
};
/** Back-compat alias used by order code. */
export type RiverShopSummary = RiverShop;

/** openapi `CatalogItem`. Containers are `container:<inventoryItemId>` with price 0. */
export type RiverCatalogItem = {
  id: string;
  name: string;
  priceCentavos: number;
  unit?: string;
  kind: "refill" | "container_return";
};

export const CONTAINER_ITEM_PREFIX = "container:";

type BizDoc = Record<string, unknown>;

export function toCentavos(pesos: unknown): number {
  const n = Number(pesos);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.round(n * 100);
}

export function pin(biz: BizDoc): { lat: number; lng: number } | null {
  const loc = (biz.location || {}) as Record<string, unknown>;
  const lat = Number(loc.lat ?? biz.latitude);
  const lng = Number(loc.lng ?? biz.longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (lat === 0 && lng === 0) return null;
  if (Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  return { lat, lng };
}

export function address(biz: BizDoc): string | null {
  const loc = (biz.location || {}) as Record<string, unknown>;
  const a = typeof loc.address === "string" && loc.address.trim() ?
    loc.address.trim() :
    typeof biz.address === "string" && biz.address.trim() ? biz.address.trim() : "";
  return a || null;
}

function str(v: unknown): string | null {
  return typeof v === "string" && v.trim() ? v.trim() : null;
}

/** Listing rule shared by search, profile, catalog and order create. */
export function listedShopSummary(id: string, biz: BizDoc | undefined): RiverShopSummary | null {
  if (!biz) return null;
  const rm = (biz.riverMobile || {}) as Record<string, unknown>;
  // River Partner is ON by default; only an explicit listed == false hides the station.
  if (rm.listed === false) return null;
  if (biz.inactivityDeactivatedAt) return null;
  if (biz.deleted === true || biz.isDeleted === true) return null;
  const p = pin(biz);
  const a = address(biz);
  if (!p || !a) return null;
  const loc = (biz.location || {}) as Record<string, unknown>;
  const area = str(loc.city) || str(biz.city) || str(loc.barangay) || null;
  const photos = [str(biz.logo), str(biz.banner)]
    .filter((u): u is string => !!u && /^https:\/\//.test(u));
  const plan = str(biz.plan) || str(biz.subscriptionPlan);
  const phone = str(biz.phone);
  return {
    id,
    name: String(biz.businessName || biz.name || "Water station").slice(0, 120),
    address: a.slice(0, 300),
    ...(area ? { area: area.slice(0, 120) } : {}),
    location: { ...p, formattedAddress: a.slice(0, 300) },
    photos,
    ...(plan ? { plan: plan.slice(0, 40) } : {}),
    ...(phone ? { phone: phone.slice(0, 40) } : {}),
  };
}

/**
 * Direct-by-id rule (GET shop, catalog, availability, order create). Same as `listedShopSummary`,
 * plus: a station the owner explicitly listed (`riverMobile.listed == true`) that has no address
 * or map pin yet is still reachable by its id, so River Mobile customers linked straight to it
 * can see it and request a refill. It stays out of near-me search, which needs the pin/geohash.
 * Missing address/pin are returned as empty address and no `location`.
 */
export function directShopSummary(id: string, biz: BizDoc | undefined): RiverShopSummary | null {
  const listed = listedShopSummary(id, biz);
  if (listed) return listed;
  if (!biz) return null;
  const rm = (biz.riverMobile || {}) as Record<string, unknown>;
  if (rm.listed !== true) return null;
  if (biz.inactivityDeactivatedAt) return null;
  if (biz.deleted === true || biz.isDeleted === true) return null;
  const p = pin(biz);
  const a = address(biz);
  const loc = (biz.location || {}) as Record<string, unknown>;
  const area = str(loc.city) || str(biz.city) || str(loc.barangay) || null;
  const photos = [str(biz.logo), str(biz.banner)]
    .filter((u): u is string => !!u && /^https:\/\//.test(u));
  const plan = str(biz.plan) || str(biz.subscriptionPlan);
  const phone = str(biz.phone);
  const addr = a ? a.slice(0, 300) : "";
  return {
    id,
    name: String(biz.businessName || biz.name || "Water station").slice(0, 120),
    address: addr,
    ...(area ? { area: area.slice(0, 120) } : {}),
    ...(p ? { location: { ...p, formattedAddress: addr } } : {}),
    photos,
    ...(plan ? { plan: plan.slice(0, 40) } : {}),
    ...(phone ? { phone: phone.slice(0, 40) } : {}),
  } as RiverShopSummary;
}

export type ShopsCursor = { o: number; k: string };

export function encodeCursor(c: ShopsCursor): string {
  return Buffer.from(JSON.stringify(c), "utf8").toString("base64url");
}

export function decodeCursor(raw: unknown): ShopsCursor | null {
  if (typeof raw !== "string" || !raw || raw.length > 200) return null;
  try {
    const c = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
    if (typeof c?.o !== "number" || !Number.isInteger(c.o) || c.o < 0 || typeof c?.k !== "string") {
      return null;
    }
    return c as ShopsCursor;
  } catch {
    return null;
  }
}

export type ListShopsQuery = {
  lat: number;
  lng: number;
  radiusKm: number;
  limit: number;
  cursor: ShopsCursor | null;
};

export function parseListShopsQuery(q: Record<string, unknown>): ListShopsQuery {
  const lat = Number(q.lat);
  const lng = Number(q.lng);
  if (!Number.isFinite(lat) || Math.abs(lat) > 90 || !Number.isFinite(lng) || Math.abs(lng) > 180 ||
    q.lat === undefined || q.lng === undefined || q.lat === "" || q.lng === "") {
    throw new RiverHttpError(400, "invalid_request", "Bad Request", "lat and lng are required");
  }
  const radiusKm = q.radiusKm === undefined ? SHOPS_LIMITS.defaultRadiusKm : Number(q.radiusKm);
  if (!Number.isFinite(radiusKm) || radiusKm <= 0 || radiusKm > SHOPS_LIMITS.maxRadiusKm) {
    throw new RiverHttpError(400, "invalid_request", "Bad Request", "radiusKm must be > 0 and <= 200");
  }
  const limit = q.limit === undefined ? SHOPS_LIMITS.defaultLimit : Number(q.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > SHOPS_LIMITS.maxLimit) {
    throw new RiverHttpError(400, "invalid_request", "Bad Request", "limit must be 1..50");
  }
  let cursor: ShopsCursor | null = null;
  if (q.cursor !== undefined) {
    cursor = decodeCursor(q.cursor);
    if (!cursor) throw new RiverHttpError(400, "invalid_request", "Bad Request", "cursor invalid");
  }
  return { lat, lng, radiusKm, limit, cursor };
}

function queryKey(q: ListShopsQuery): string {
  return `${q.lat.toFixed(5)},${q.lng.toFixed(5)},${q.radiusKm}`;
}

export class RiverShopsService {
  constructor(private readonly db: Firestore) {}

  async listShops(q: ListShopsQuery): Promise<{ shops: RiverShop[]; nextCursor: string | null }> {
    const key = queryKey(q);
    if (q.cursor && q.cursor.k !== key) {
      throw new RiverHttpError(400, "invalid_request", "Bad Request", "cursor does not match query");
    }
    const precision = geohashPrecisionForRadiusKm(q.radiusKm);
    const cells = geohashNeighborhood(q.lat, q.lng, precision);
    const snaps = await Promise.all(
      cells.map((cell) =>
        this.db
          .collection("businesses")
          .orderBy("riverMobile.geohash")
          .startAt(cell)
          .endAt(cell + "\uf8ff")
          .limit(SHOPS_LIMITS.perCellLimit)
          .get(),
      ),
    );
    const seen = new Set<string>();
    const rows: RiverShopSummary[] = [];
    for (const snap of snaps) {
      for (const doc of snap.docs) {
        if (seen.has(doc.id)) continue;
        seen.add(doc.id);
        const s = listedShopSummary(doc.id, doc.data() as BizDoc);
        if (!s) continue;
        if (!s.location) continue;
        const d = haversineKm(q.lat, q.lng, s.location.lat, s.location.lng);
        if (d > q.radiusKm) continue;
        rows.push({
          ...s,
          distanceKm: Math.round(d * 100) / 100,
          waterQuality: shopWaterQuality(doc.data() as BizDoc),
        });
      }
    }
    rows.sort((a, b) => (a.distanceKm! - b.distanceKm!) || a.id.localeCompare(b.id));
    const offset = q.cursor?.o ?? 0;
    const shops = rows.slice(offset, offset + q.limit);
    const nextOffset = offset + shops.length;
    return {
      shops,
      nextCursor: nextOffset < rows.length ? encodeCursor({ o: nextOffset, k: key }) : null,
    };
  }

  async getListedShopDoc(shopId: string): Promise<{ summary: RiverShopSummary; biz: BizDoc }> {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(shopId)) {
      throw new RiverHttpError(404, "not_found", "Not Found");
    }
    const snap = await this.db.collection("businesses").doc(shopId).get();
    const biz = snap.exists ? (snap.data() as BizDoc) : undefined;
    const summary = directShopSummary(shopId, biz);
    if (!summary || !biz) throw new RiverHttpError(404, "not_found", "Not Found");
    return { summary, biz };
  }

  async getShop(shopId: string): Promise<RiverShop> {
    const { summary, biz } = await this.getListedShopDoc(shopId);
    return { ...summary, waterQuality: shopWaterQuality(biz) };
  }

  /** Products the station shows on its customer order form (capped read, no index needed). */
  async listOrderableProducts(shopId: string): Promise<DeliveryProduct[]> {
    const snap = await this.db
      .collection("businesses")
      .doc(shopId)
      .collection("products")
      .limit(SHOPS_LIMITS.maxCatalogProducts)
      .get();
    return snap.docs
      .map((d) => serializeProduct(d.id, d.data() as Record<string, unknown>))
      .filter((p) => p.active && p.showInCustomerOrder && !p.itemOnly && p.name)
      .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || a.name.localeCompare(b.name));
  }

  async listCollectibleContainers(
    shopId: string,
    products: DeliveryProduct[],
  ): Promise<Array<{ id: string; name: string }>> {
    const ids = Array.from(
      new Set(products.map((p) => p.containerItemId).filter((v): v is string => !!v)),
    ).slice(0, SHOPS_LIMITS.maxContainers);
    const inv = this.db.collection("businesses").doc(shopId).collection("inventory_items");
    const snaps = await Promise.all(ids.map((id) => inv.doc(id).get()));
    return snaps
      .filter((s) => s.exists)
      .map((s) => ({ id: s.id, name: String((s.data() || {}).name || "Container").slice(0, 120) }));
  }

  async getCatalog(shopId: string): Promise<{ items: RiverCatalogItem[] }> {
    await this.getListedShopDoc(shopId);
    const products = await this.listOrderableProducts(shopId);
    const containers = await this.listCollectibleContainers(shopId, products);
    return {
      items: [
        ...products.map((p) => ({
          id: p.id,
          name: p.variantLabel && !p.name.includes(p.variantLabel) ?
            `${p.name} (${p.variantLabel})`.slice(0, 160) : p.name,
          priceCentavos: toCentavos(p.unitPrice),
          unit: "refill",
          kind: "refill" as const,
        })),
        ...containers.map((c) => ({
          id: `${CONTAINER_ITEM_PREFIX}${c.id}`,
          name: `Return / collect: ${c.name}`.slice(0, 160),
          priceCentavos: 0,
          unit: "container",
          kind: "container_return" as const,
        })),
      ],
    };
  }

  /** openapi Availability: delivery stations have no slots; stock = has orderable products. */
  async getAvailability(
    shopId: string,
    date: unknown,
  ): Promise<{ date: string; inStock: boolean }> {
    if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
      Number.isNaN(Date.parse(`${date}T00:00:00+08:00`))) {
      throw new RiverHttpError(400, "invalid_request", "Bad Request", "date must be YYYY-MM-DD");
    }
    await this.getListedShopDoc(shopId);
    const products = await this.listOrderableProducts(shopId);
    return { date, inStock: products.length > 0 };
  }
}
