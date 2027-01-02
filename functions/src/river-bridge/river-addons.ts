/**
 * Canonical River Mobile Water Refill add-ons. Prices are decided here (or from the station's own
 * catalog row for that option), never from the client.
 */

export const RIVER_ADD_ON_PREFIX = "river-addon-";
export const RIVER_ADD_ON_INCLUDED_CLEANING_ID = "river-addon-cleaning-included";

export type RiverAddOnKind = "dispensers" | "new-gallons" | "sanitary-visits";

export interface RiverAddOnDef {
  id: string;
  kind: RiverAddOnKind;
  name: string;
  priceCentavos: number;
}

export const RIVER_ADD_ONS: RiverAddOnDef[] = [
  { id: "river-addon-dispenser-floor", kind: "dispensers", name: "Hot & Cold Floor Dispenser", priceCentavos: 300000 },
  { id: "river-addon-dispenser-table", kind: "dispensers", name: "Table-Top Dispenser", priceCentavos: 300000 },
  { id: "river-addon-gallon-slim", kind: "new-gallons", name: "5-Gallon Slim Container", priceCentavos: 25000 },
  { id: "river-addon-gallon-round", kind: "new-gallons", name: "5-Gallon Round Container", priceCentavos: 25000 },
  { id: "river-addon-cleaning-deep-clean", kind: "sanitary-visits", name: "Dispenser Deep Cleaning", priceCentavos: 65000 },
  { id: RIVER_ADD_ON_INCLUDED_CLEANING_ID, kind: "sanitary-visits", name: "Dispenser Deep Cleaning", priceCentavos: 65000 },
];

const OPTION_MATCH: Record<string, RegExp> = {
  "river-addon-dispenser-floor": /floor|standing|hot/i,
  "river-addon-dispenser-table": /table|desktop|counter/i,
  "river-addon-gallon-slim": /slim|narrow/i,
  "river-addon-gallon-round": /round/i,
  "river-addon-cleaning-deep-clean": /clean|sanitize|sanitise/i,
};

const KIND_MATCH: Record<RiverAddOnKind, RegExp> = {
  dispensers: /dispenser/i,
  "new-gallons": /\bnew\b.*\b(gallon|container|bottle|jug)s?\b|\b(gallon|container|bottle|jug)s?\b.*\bnew\b|\bempty\b.*\b(gallon|container)s?\b/i,
  "sanitary-visits": /sanitar|cleaning|deep clean/i,
};

export function isRiverAddOnId(id: string): boolean {
  return id.startsWith(RIVER_ADD_ON_PREFIX);
}

export function riverAddOnById(id: string): RiverAddOnDef | undefined {
  return RIVER_ADD_ONS.find((row) => row.id === id);
}

/** The station's own catalog row for this add-on option, when the station lists it. */
export function stationAddOnProduct<T extends { name: string }>(def: RiverAddOnDef, products: T[]): T | undefined {
  const optionId = def.id === RIVER_ADD_ON_INCLUDED_CLEANING_ID ? "river-addon-cleaning-deep-clean" : def.id;
  return products.find((p) => {
    if (/\bpurified\b/i.test(p.name)) return false;
    if (!KIND_MATCH[def.kind].test(p.name)) return false;
    if (def.kind === "sanitary-visits" && /dispenser/i.test(p.name) && !/clean|sanitar|inspect/i.test(p.name)) return false;
    return OPTION_MATCH[optionId].test(p.name);
  });
}

export interface PricedAddOn {
  productId: string;
  name: string;
  qty: number;
  unitPriceCentavos: number;
  addOn: true;
}

/**
 * Price add-on lines. `sanitaryIncluded` is verified by the River Bridge; the included line covers
 * one visit at 0, and any extra quantity on that line is charged.
 */
export function priceRiverAddOns(
  lines: Array<{ id: string; qty: number }>,
  products: Array<{ name: string; unitPrice: number }>,
  sanitaryIncluded: boolean,
): PricedAddOn[] {
  const out: PricedAddOn[] = [];
  for (const line of lines) {
    const def = riverAddOnById(line.id);
    if (!def) continue;
    const listed = stationAddOnProduct(def, products);
    const unit = listed && Number.isFinite(listed.unitPrice) && listed.unitPrice >= 0 ? Math.round(listed.unitPrice * 100) : def.priceCentavos;
    const name = listed?.name ?? def.name;
    if (def.id === RIVER_ADD_ON_INCLUDED_CLEANING_ID && sanitaryIncluded) {
      out.push({ productId: def.id, name, qty: 1, unitPriceCentavos: 0, addOn: true });
      if (line.qty > 1) out.push({ productId: "river-addon-cleaning-deep-clean", name, qty: line.qty - 1, unitPriceCentavos: unit, addOn: true });
      continue;
    }
    out.push({ productId: def.id, name, qty: line.qty, unitPriceCentavos: unit, addOn: true });
  }
  const merged: PricedAddOn[] = [];
  for (const row of out) {
    const same = merged.find((m) => m.productId === row.productId && m.unitPriceCentavos === row.unitPriceCentavos);
    if (same) same.qty += row.qty;
    else merged.push({ ...row });
  }
  return merged;
}
