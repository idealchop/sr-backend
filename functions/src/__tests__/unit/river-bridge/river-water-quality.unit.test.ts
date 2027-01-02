import { describe, expect, it } from "vitest";
import { buildHarness, seedListedShop, send } from "./harness";
import { shopWaterQuality } from "../../../river-bridge/river-water-quality";

const OLD = "https://cdn.example/old.webp";
const NEW = "https://cdn.example/new.webp";

const native = {
  id: "native-1",
  kind: "doh",
  month: "2026-12",
  fileName: "lab.jpg",
  url: NEW,
  uploadedAt: "2026-12-15T02:00:00.000Z",
  resultText: "Mach Union Laboratories Inc. Certificate of Analysis. " +
    "Collected 2026-12-10 12:00 PM. Reported 2026-12-14. " +
    "Heterotrophic Plate Count 160 CFU/mL (limit <500), Passed. " +
    "Thermotolerant (Fecal) Coliform < 1.1 MPN/100mL (limit <1.1), Passed. " +
    "Total Coliform < 1.1 MPN/100mL (limit <1.1), Passed.",
  measurements: [
    { key: "hpc", label: "Heterotrophic Plate Count", value: "160 CFU/mL", passed: true },
    { key: "fecalColiform", label: "Thermotolerant (Fecal) Coliform",
      value: "< 1.1 MPN/100mL", passed: true },
    { key: "coliform", label: "Total coliform", value: "< 1.1 MPN/100mL", passed: true },
  ],
  passed: true,
};

const stored = {
  hpcCfuMl: 120,
  fecalColiformMpn: "<1.1",
  totalColiformMpn: "<1.1",
  testedAt: "2026-12-10T12:00:00+08:00",
  reportedAt: "2026-12-14",
  source: "Stored Laboratory",
  passed: true,
  certificateUrl: "https://cdn.example/stored.webp",
};

const expectedNative = {
  hpcCfuMl: 160,
  fecalColiformMpn: "<1.1",
  totalColiformMpn: "<1.1",
  testedAt: "2026-12-10T12:00:00+08:00",
  reportedAt: "2026-12-14",
  source: "Mach Union Laboratories Inc.",
  labName: "Mach Union Laboratories Inc.",
  passed: true,
  certificateUrl: NEW,
};

async function responses(over: Record<string, unknown>) {
  const h = buildHarness();
  seedListedShop(h.db, "station", over);
  const detail = await send(h, { path: "/river/v1/shops/station" });
  const list = await send(h, { path: "/river/v1/shops?lat=14.6507&lng=121.0494&radiusKm=5" });
  expect(detail.status).toBe(200);
  expect(list.status).toBe(200);
  return { detail: detail.body.shop, list: list.body.shops[0] };
}

describe("River shop water tests", () => {
  it("returns stored waterQuality on detail and list responses", async () => {
    const r = await responses({ waterQuality: stored, partnerRequirements: [native] });
    for (const shop of [r.detail, r.list]) {
      expect(shop.waterQuality).toMatchObject(stored);
      expect(shop.partnerRequirements).toBeUndefined();
    }
  });

  it("fills missing stored metadata from the same native certificate", async () => {
    const r = await responses({
      waterQuality: {
        hpcCfuMl: 160, fecalColiformMpn: "<1.1", totalColiformMpn: "<1.1",
        testedAt: expectedNative.testedAt, source: "Mach Union Laboratories Inc.",
        certificateUrl: NEW,
      },
      partnerRequirements: [native],
    });
    expect(r.detail.waterQuality).toEqual(expectedNative);
  });

  it("uses the latest passed native DOH certificate automatically", async () => {
    const r = await responses({
      partnerRequirements: [
        { ...native, id: "old", url: OLD, uploadedAt: "2026-11-15T00:00:00Z" },
        { ...native, id: "failed", url: "https://cdn.example/failed.webp",
          uploadedAt: "2026-12-20T00:00:00Z", passed: false },
        native,
        { ...native, id: "permit", kind: "business_permit",
          url: "https://cdn.example/permit.webp", uploadedAt: "2026-12-21T00:00:00Z" },
        { id: "unverified", kind: "doh", url: "https://cdn.example/unverified.webp",
          uploadedAt: "2026-12-22T00:00:00Z" },
      ],
    });
    expect(r.detail.waterQuality).toEqual(expectedNative);
    expect(r.list.waterQuality).toEqual(expectedNative);
  });

  it("returns native measurements for standard DOH uploads", async () => {
    const r = await responses({
      partnerRequirements: [{
        id: "standard", category: "doh", fileUrl: NEW, passed: true,
        uploadedAt: "2026-12-29T08:09:15.249Z",
        measurements: [
          { key: "ph", label: "pH", value: "7.2", passed: true },
          { key: "tds", label: "TDS", value: "120 ppm", passed: true },
          { key: "turbidity", label: "Turbidity", value: "1.1 NTU", passed: true },
          { key: "chlorine", label: "Residual chlorine", value: "0.4 mg/L", passed: true },
          { key: "coliform", label: "Total coliform", value: "Absent", passed: true },
        ],
      }],
    });
    expect(r.detail.waterQuality).toMatchObject({
      certificateUrl: NEW, passed: true, testedAt: "2026-12-29T08:09:15.249Z",
      totalColiformMpn: "Absent", ph: 7.2, tdsPpm: 120, turbidityNtu: 1.1, chlorineMgL: 0.4,
    });
  });

  it.each(["fileUrl", "webUrl", "url", "certificateUrl"])(
    "falls back to a native %s when stored waterQuality has no certificate",
    (field) => {
      const { certificateUrl, ...withoutCertificate } = stored;
      expect(certificateUrl).toBeTruthy();
      const q = shopWaterQuality({
        waterQuality: withoutCertificate,
        partnerRequirements: [{
          category: "water_test", testedAt: stored.testedAt, passed: true, [field]: NEW,
        }],
      });
      expect(q?.certificateUrl).toBe(NEW);
    },
  );

  it("prefers the stored certificate URL for the same test", () => {
    const q = shopWaterQuality({
      waterQuality: { ...stored, testedAt: "2026-12-29" },
      partnerRequirements: [native],
    });
    expect(q?.certificateUrl).toBe(stored.certificateUrl);
  });

  it("switches to a newer passed native upload instead of keeping stale stored data", () => {
    const newer = {
      ...native, id: "newer", url: "https://cdn.example/january.webp",
      uploadedAt: "2027-01-20T00:00:00Z",
      resultText: "",
      testedAt: "2027-01-18",
      measurements: [{ key: "hpc", label: "Heterotrophic Plate Count",
        value: "80 CFU/mL", passed: true }],
    };
    const q = shopWaterQuality({
      waterQuality: { ...stored, certificateUrl: NEW },
      partnerRequirements: [newer, native],
    });
    expect(q).toMatchObject({
      hpcCfuMl: 80, testedAt: "2027-01-18", certificateUrl: newer.url,
      fecalColiformMpn: null,
    });
  });

  it("reads passed microbiological results from native OCR text", () => {
    expect(shopWaterQuality({
      partnerRequirements: [{ ...native, measurements: [], passed: false }],
    })).toEqual(expectedNative);
    expect(shopWaterQuality({
      partnerRequirements: [{
        ...native, measurements: [], passed: false,
        resultText: native.resultText.replace("160 CFU/mL (limit <500), Passed",
          "900 CFU/mL (limit <500), Failed"),
      }],
    })).toBeNull();
  });

  it.each([
    {},
    { waterQuality: null, partnerRequirements: null },
    { waterQuality: {}, partnerRequirements: [] },
    { waterQuality: "invalid", partnerRequirements: "invalid" },
    { waterQuality: [], partnerRequirements: [null, 3, "invalid", []] },
    { partnerRequirements: [{ ...native, passed: false }] },
  ])("returns null without a usable water test: %j", async (over) => {
    const r = await responses(over as Record<string, unknown>);
    expect(r.detail.waterQuality).toBeNull();
    expect(r.list.waterQuality).toBeNull();
  });

  it("supports directly linked stations and Firestore timestamps", async () => {
    const h = buildHarness();
    h.db.put("businesses/direct", {
      businessName: "Direct station",
      riverMobile: { listed: true },
      waterQuality: {
        ...stored,
        hpcCfuMl: 0,
        testedAt: { seconds: Date.parse("2026-12-10T04:00:00Z") / 1000 },
      },
    });
    expect(shopWaterQuality({
      waterQuality: {
        ...stored,
        testedAt: { toDate: () => new Date("2026-12-10T04:00:00Z") },
      },
    })?.testedAt).toBe("2026-12-10T04:00:00.000Z");
    const r = await send(h, { path: "/river/v1/shops/direct" });
    expect(r.status).toBe(200);
    expect(r.body.shop.waterQuality).toMatchObject({
      hpcCfuMl: 0, testedAt: "2026-12-10T04:00:00.000Z",
    });
  });

  it("does not return unsafe certificate URLs", () => {
    const q = shopWaterQuality({
      waterQuality: { ...stored, certificateUrl: "javascript:alert(1)" },
      partnerRequirements: [{ ...native, url: NEW }],
    });
    expect(q?.certificateUrl).toBe(NEW);
  });
});
