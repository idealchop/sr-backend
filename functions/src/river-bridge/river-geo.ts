/** Geohash + distance helpers for the capped, indexed near-me shop query. */

const BASE32 = "0123456789bcdefghjkmnpqrstuvwxyz";

export function encodeGeohash(lat: number, lng: number, precision = 9): string {
  let latMin = -90;
  let latMax = 90;
  let lngMin = -180;
  let lngMax = 180;
  let hash = "";
  let bit = 0;
  let ch = 0;
  let even = true;
  while (hash.length < precision) {
    if (even) {
      const mid = (lngMin + lngMax) / 2;
      if (lng >= mid) {
        ch = (ch << 1) | 1;
        lngMin = mid;
      } else {
        ch = ch << 1;
        lngMax = mid;
      }
    } else {
      const mid = (latMin + latMax) / 2;
      if (lat >= mid) {
        ch = (ch << 1) | 1;
        latMin = mid;
      } else {
        ch = ch << 1;
        latMax = mid;
      }
    }
    even = !even;
    if (++bit === 5) {
      hash += BASE32[ch];
      bit = 0;
      ch = 0;
    }
  }
  return hash;
}

export function decodeGeohashBounds(hash: string): {
  latMin: number; latMax: number; lngMin: number; lngMax: number;
} {
  let latMin = -90;
  let latMax = 90;
  let lngMin = -180;
  let lngMax = 180;
  let even = true;
  for (const c of hash) {
    const idx = BASE32.indexOf(c);
    if (idx < 0) throw new Error("INVALID_GEOHASH");
    for (let n = 4; n >= 0; n--) {
      const bitN = (idx >> n) & 1;
      if (even) {
        const mid = (lngMin + lngMax) / 2;
        if (bitN) lngMin = mid; else lngMax = mid;
      } else {
        const mid = (latMin + latMax) / 2;
        if (bitN) latMin = mid; else latMax = mid;
      }
      even = !even;
    }
  }
  return { latMin, latMax, lngMin, lngMax };
}

/** Center cell plus its 8 neighbours at the same precision (deduped). */
export function geohashNeighborhood(lat: number, lng: number, precision: number): string[] {
  const center = encodeGeohash(lat, lng, precision);
  const b = decodeGeohashBounds(center);
  const dLat = b.latMax - b.latMin;
  const dLng = b.lngMax - b.lngMin;
  const cLat = (b.latMin + b.latMax) / 2;
  const cLng = (b.lngMin + b.lngMax) / 2;
  const out = new Set<string>();
  for (const dy of [-1, 0, 1]) {
    for (const dx of [-1, 0, 1]) {
      const la = Math.max(-89.999999, Math.min(89.999999, cLat + dy * dLat));
      let ln = cLng + dx * dLng;
      if (ln > 180) ln -= 360;
      if (ln < -180) ln += 360;
      out.add(encodeGeohash(la, ln, precision));
    }
  }
  return Array.from(out).sort();
}

/**
 * Precision whose cell is at least `radiusKm` on its shorter side, so the 3x3
 * neighbourhood fully covers the search circle. Max radius supported is 20 km (p4).
 */
export function geohashPrecisionForRadiusKm(radiusKm: number): number {
  if (radiusKm <= 0.6) return 6;
  if (radiusKm <= 4.8) return 5;
  // A 3x3 block covers the radius when the cell's short side >= radius.
  if (radiusKm <= 19) return 4; // ~39 x 19.5 km
  if (radiusKm <= 150) return 3; // ~156 x 156 km
  return 2; // ~1250 x 625 km (openapi max radiusKm = 200)
}

export function haversineKm(aLat: number, aLng: number, bLat: number, bLng: number): number {
  const R = 6371.0088;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(bLat - aLat);
  const dLng = toRad(bLng - aLng);
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(aLat)) * Math.cos(toRad(bLat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
}
