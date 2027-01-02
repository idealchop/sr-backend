type Rec = Record<string, unknown>;
type Micro = number | string;

export type RiverWaterQuality = {
  hpcCfuMl: number | null;
  fecalColiformMpn: Micro | null;
  totalColiformMpn: Micro | null;
  testedAt: string | null;
  reportedAt?: string;
  source: string | null;
  labName: string | null;
  passed: boolean | null;
  certificateUrl: string | null;
  tdsPpm?: number;
  ph?: number;
  turbidityNtu?: number;
  chlorineMgL?: number;
};

function rec(v: unknown): Rec | null {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? v as Rec : null;
}

function text(...values: unknown[]): string | null {
  for (const v of values) {
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return null;
}

function normal(v: unknown): string {
  return typeof v === "string" ? v.trim().toLowerCase().replace(/[^a-z0-9]/g, "") : "";
}

function url(...values: unknown[]): string | null {
  for (const v of values) {
    const s = text(v);
    if (!s) continue;
    try {
      const parsed = new URL(s);
      if (parsed.protocol === "https:" || parsed.protocol === "http:") return s;
    } catch {
      // Ignore malformed URLs and try the next available certificate.
    }
  }
  return null;
}

function date(...values: unknown[]): string | null {
  for (const v of values) {
    try {
      let d: Date | null = null;
      if (typeof v === "string" && v.trim()) {
        const s = v.trim();
        const local = s.match(
          /^(\d{4}-\d{2}-\d{2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)$/i,
        );
        if (local) {
          let hour = Number(local[2]) % 12;
          if (local[5].toUpperCase() === "PM") hour += 12;
          const iso = local[1] + "T" + String(hour).padStart(2, "0") + ":" +
            local[3] + ":" + (local[4] || "00") + "+08:00";
          if (Number.isFinite(Date.parse(iso))) return iso;
        } else if (Number.isFinite(Date.parse(s))) {
          return s;
        }
      } else if (v instanceof Date) {
        d = v;
      } else {
        const r = rec(v);
        if (r && typeof r.toDate === "function") {
          d = (r.toDate as () => Date).call(v);
        } else if (r && typeof (r.seconds ?? r._seconds) === "number") {
          d = new Date(Number(r.seconds ?? r._seconds) * 1000);
        }
      }
      if (d instanceof Date && Number.isFinite(d.getTime())) return d.toISOString();
    } catch {
      // Malformed dates must not prevent the shop from being returned.
    }
  }
  return null;
}

function time(v: string | null | undefined): number {
  return v ? Date.parse(v) : -Infinity;
}

const MONTH = "(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|" +
  "Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)";
const TEXT_DATE = "(\\d{4}-\\d{2}-\\d{2}(?:[ T]\\d{1,2}:\\d{2}(?::\\d{2})?" +
  "(?:\\s*[AP]M)?)?|" + MONTH + "\\.?\\s+\\d{1,2},?\\s+\\d{4}|" +
  "\\d{1,2}\\s+" + MONTH + "\\.?,?\\s+\\d{4})";

function textDate(raw: string, labels: string): string | null {
  const match = raw.match(new RegExp(
    "\\b(?:" + labels + ")\\b\\s*(?:date|on)?\\s*[:\\-]?\\s*" + TEXT_DATE, "i",
  ));
  return match ? date(match[1]) : null;
}

type ParsedMicro = { value: Micro; qualifier: string; n: number } | null;

function parseMicro(v: unknown, qualitative = true): ParsedMicro {
  if (typeof v === "number") {
    return Number.isFinite(v) && v >= 0 ? { value: v, qualifier: "", n: v } : null;
  }
  if (typeof v !== "string") return null;
  const s = v.trim();
  const m = s.match(
    /^(<=|>=|[<>≤≥])?\s*(\d+(?:,\d{3})*(?:\.\d+)?)\s*(?:(?:CFU|MPN)(?:\s*\/\s*\d*\s*mL)?)?$/i,
  );
  if (m) {
    const n = Number(m[2].replace(/,/g, ""));
    if (!Number.isFinite(n)) return null;
    const q = m[1] === "<=" ? "≤" : m[1] === ">=" ? "≥" : m[1] || "";
    return { value: q ? q + n : n, qualifier: q, n };
  }
  if (qualitative && /^(absent|not detected|negative|present|detected|positive)$/i.test(s)) {
    return {
      value: s,
      qualifier: /^(absent|not detected|negative)$/i.test(s) ? "absent" : "present",
      n: 0,
    };
  }
  return null;
}

function micro(...values: unknown[]): Micro | null {
  let qualitative: Micro | null = null;
  for (const v of values) {
    const p = parseMicro(v);
    if (!p) continue;
    if (p.qualifier !== "absent" && p.qualifier !== "present") return p.value;
    if (qualitative === null) qualitative = p.value;
  }
  return qualitative;
}

function hpc(...values: unknown[]): number | null {
  for (const v of values) {
    const p = parseMicro(v, false);
    if (p && !p.qualifier) return p.n;
  }
  return null;
}

function numeric(...values: unknown[]): number | null {
  for (const v of values) {
    if (typeof v === "number" && Number.isFinite(v)) return v;
    if (typeof v === "string") {
      const m = v.trim().match(/^(\d+(?:\.\d+)?)\s*(?:ppm|mg\/L|NTU)?$/i);
      if (m) return Number(m[1]);
    }
  }
  return null;
}

const HPC_LABEL = "(?:heterotrophic\\s+plate\\s+count|standard\\s+plate\\s+count|" +
  "aerobic\\s+plate\\s+count|HPC)";
const FECAL_LABEL = "(?:thermotolerant\\s*\\(\\s*fa?ecal\\s*\\)\\s*coliforms?|" +
  "thermotolerant\\s+coliforms?|fa?ecal\\s+coliforms?)";
const TOTAL_LABEL = "(?:total\\s+coliforms?)";

function textMicro(raw: string, label: string): Micro | null {
  const re = new RegExp(
    "\\b" + label + "\\b\\s*" +
    "(?:\\(\\s*(?:CFU|MPN)(?:\\s*\\/\\s*\\d*\\s*mL)?\\s*\\)\\s*)?" +
    "[:\\-]?\\s*(?:result\\s*[:\\-]?\\s*)?" +
    "((?:<=|>=|[<>≤≥])?\\s*(?:\\d+(?:,\\d{3})*(?:\\.\\d+)?)|" +
    "not\\s+detected|absent|negative|present|detected|positive)",
    "i",
  );
  const m = raw.match(re);
  if (!m) return null;
  return micro(m[1]);
}

function certificateUrl(e: Rec): string | null {
  const urls = rec(e.urls) || {};
  return url(
    e.certificateUrl, e.fileUrl, e.webUrl, e.url,
    urls.web, urls.original,
  );
}

type NativeTest = {
  entry: Rec;
  quality: RiverWaterQuality;
  uploadedAt: string | null;
  labDate: string | null;
  passed: boolean;
};

function isWaterTest(e: Rec): boolean {
  return [e.kind, e.category, e.type].some((v) =>
    ["doh", "dohcompliance", "dohcompliances", "watertest", "watertests",
      "waterquality", "dohwatertest", "dohwaterquality"].includes(normal(v)),
  );
}

function statusPassed(e: Rec): boolean | null {
  if (typeof e.passed === "boolean") return e.passed;
  const s = normal(e.status || e.result);
  if (["passed", "pass", "approved", "verified"].includes(s)) return true;
  if (["failed", "fail", "rejected", "pending"].includes(s)) return false;
  return null;
}

function nativeTest(e: Rec): NativeTest {
  const raw = text(e.resultText) || "";
  const nested = rec(e.waterQuality) || {};
  const measurements = Array.isArray(e.measurements) ?
    e.measurements.map(rec).filter((m): m is Rec => m !== null) : [];

  const find = (keys: string[], labels: RegExp): unknown => {
    const m = measurements.find((row) => keys.includes(normal(row.key))) ||
      measurements.find((row) => typeof row.label === "string" && labels.test(row.label));
    return m?.value;
  };

  const fecalMeasure = find(
    ["fecalcoliform", "fecalcoliformmpn",
      "thermotolerantcoliform", "faecalcoliform"],
    /fa?ecal\s*\)?\s*coliform|thermotolerant.*coliform/i,
  );
  const totalMeasure = find(
    ["coliform", "totalcoliform", "totalcoliformmpn"],
    /^\s*(?:total\s+)?coliform/i,
  );

  const hpcCfuMl = hpc(
    e.hpcCfuMl, nested.hpcCfuMl,
    find(["hpc", "hpccfuml", "heterotrophicplatecount"], /heterotrophic\s+plate\s+count/i),
    textMicro(raw, HPC_LABEL),
  );
  const fecalColiformMpn = micro(
    e.fecalColiformMpn, nested.fecalColiformMpn, fecalMeasure, textMicro(raw, FECAL_LABEL),
  );
  const totalText = textMicro(raw, TOTAL_LABEL);
  const totalColiformMpn = micro(
    e.totalColiformMpn, nested.totalColiformMpn, totalMeasure, totalText,
  );

  const uploadedAt = date(e.uploadedAt, e.createdAt, e.updatedAt);
  const tested = date(e.testedAt, nested.testedAt, e.collectedAt) ||
    textDate(raw, "(?:date\\s+(?:of\\s+)?(?:collection|collected|sampling|tested|testing)|" +
      "collection\\s+date|sampling\\s+date|collected|sampled|tested|test\\s+date)");
  const reported = date(e.reportedAt, nested.reportedAt) ||
    textDate(raw, "(?:date\\s+(?:of\\s+)?report(?:ed)?|report(?:ed)?\\s+date|" +
      "date\\s+released|reported|released)");
  const month = text(e.month);
  const monthDate = month && /^\d{4}-(0[1-9]|1[0-2])$/.test(month) ? month + "-01" : null;

  let lab = text(e.labName, nested.labName, e.laboratory, e.source, nested.source, e.testedBy);
  if (!lab) {
    const labeled = raw.match(
      /\b(?:laboratory|lab(?:oratory)?\s+name|tested\s+by)\s*:\s*([^.;\n]+)/i,
    );
    const named = raw.match(
      new RegExp(
        "\\b(?:[A-Z][A-Za-z&-]*\\s+){1,5}" +
        "(?:Laboratories|Laboratory|Labs|LABORATORIES|LABORATORY)(?:\\s+(?:Inc\\.?|INC\\.?|Ltd\\.?|Corp\\.?))?",
      ),
    );
    lab = labeled ? labeled[1].trim() : named ? named[0].trim() : null;
  }

  let passed = statusPassed(e) === true;
  // The native OCR reader does not recognize every microbiological report.
  // Recover only reports for which it recorded no measurements at all.
  if (!passed && measurements.length === 0 &&
      !["failed", "fail", "rejected", "pending"].includes(normal(e.status))) {
    const h = parseMicro(hpcCfuMl);
    const f = parseMicro(fecalColiformMpn);
    const t = parseMicro(totalColiformMpn);
    const hOk = !h || (!h.qualifier && h.n < 500);
    const colOk = (p: ParsedMicro) => !p || p.qualifier === "absent" ||
      (p.n <= 1.1 && p.qualifier === "<") || (p.n === 0 && !p.qualifier);
    const explicitlyFailed = /\b(?:failed|not\s+passed|did\s+not\s+pass|rejected)\b/i
      .test(raw) || measurements.length > 0;
    const anyTotalPresent = /\btotal\s+coliforms?\s*[:=-]?\s*(?:present|positive|detected)\b/i
      .test(raw);
    if ((h || f || t) && hOk && colOk(f) && colOk(t) &&
        !explicitlyFailed && !anyTotalPresent && /\b(?:passed|pass)\b/i.test(raw)) {
      passed = true;
    }
  }

  const quality: RiverWaterQuality = {
    hpcCfuMl,
    fecalColiformMpn,
    totalColiformMpn,
    testedAt: tested || reported || uploadedAt || monthDate,
    source: lab || "DOH water test",
    labName: lab,
    passed,
    certificateUrl: certificateUrl(e),
  };
  if (reported) quality.reportedAt = reported;

  const extras: Array<[ "tdsPpm" | "ph" | "turbidityNtu" | "chlorineMgL", string, string ]> = [
    ["tdsPpm", "tds", "tds"],
    ["ph", "ph", "ph"],
    ["turbidityNtu", "turbidity", "turbidity"],
    ["chlorineMgL", "chlorine", "chlorine"],
  ];
  for (const [field, key] of extras) {
    const n = numeric(e[field], nested[field], e[key], find([key, field.toLowerCase()], /^$/));
    // Native total coliform parsing can report "Absent" for a contradictory report.
    if (n !== null) quality[field] = n;
  }
  return {
    entry: e,
    quality,
    uploadedAt,
    labDate: reported || tested,
    passed,
  };
}

function storedQuality(w: Rec): RiverWaterQuality | null {
  const m = rec(w.microbiological) || {};
  const lab = text(w.labName, w.laboratory);
  const source = text(w.source, w.testedBy) || lab;
  const q: RiverWaterQuality = {
    hpcCfuMl: hpc(w.hpcCfuMl, w.hpc, w.heterotrophicPlateCount,
      m.hpcCfuMl, m.hpc, m.heterotrophicPlateCount),
    fecalColiformMpn: micro(w.fecalColiformMpn, w.fecalColiform,
      w.thermotolerantColiform, m.fecalColiformMpn, m.fecalColiform),
    totalColiformMpn: micro(w.totalColiformMpn, w.totalColiform,
      m.totalColiformMpn, m.totalColiform),
    testedAt: date(w.testedAt, w.collectedAt),
    source,
    labName: lab,
    passed: statusPassed(w),
    certificateUrl: url(w.certificateUrl, w.fileUrl, w.webUrl, w.url),
  };
  const reported = date(w.reportedAt);
  if (reported) q.reportedAt = reported;
  const extras: Array<[ "tdsPpm" | "ph" | "turbidityNtu" | "chlorineMgL", string ]> = [
    ["tdsPpm", "tds"], ["ph", "ph"], ["turbidityNtu", "turbidity"], ["chlorineMgL", "chlorine"],
  ];
  for (const [field, key] of extras) {
    const n = numeric(w[field], w[key]);
    if (n !== null) q[field] = n;
  }
  const hasData = q.hpcCfuMl !== null || q.fecalColiformMpn !== null ||
    q.totalColiformMpn !== null || q.certificateUrl !== null ||
    q.tdsPpm !== undefined || q.ph !== undefined ||
    q.turbidityNtu !== undefined || q.chlorineMgL !== undefined;
  return hasData ? q : null;
}

function merge(stored: RiverWaterQuality, native: NativeTest | undefined): RiverWaterQuality {
  const out = { ...stored };
  if (native) {
    const n = native.quality;
    out.hpcCfuMl = out.hpcCfuMl ?? n.hpcCfuMl;
    out.fecalColiformMpn = out.fecalColiformMpn ?? n.fecalColiformMpn;
    out.totalColiformMpn = out.totalColiformMpn ?? n.totalColiformMpn;
    out.testedAt = out.testedAt || n.testedAt;
    if (!out.reportedAt && n.reportedAt) out.reportedAt = n.reportedAt;
    out.source = out.source || n.source;
    out.labName = out.labName || n.labName || out.source;
    out.passed = out.passed ?? n.passed;
    out.certificateUrl = out.certificateUrl || n.certificateUrl;
    for (const field of ["tdsPpm", "ph", "turbidityNtu", "chlorineMgL"] as const) {
      if (out[field] === undefined && n[field] !== undefined) out[field] = n[field];
    }
  }
  out.labName = out.labName || out.source;
  return out;
}

function storedDateIsNewer(stored: RiverWaterQuality, latest: NativeTest): boolean {
  const current = stored.reportedAt || stored.testedAt;
  if (!current || !latest.labDate) return false;
  // The stored test may record the collection date while the report records its release.
  if (time(current) === time(latest.quality.testedAt)) return false;
  if (current.slice(0, 10) === latest.labDate.slice(0, 10)) return false;
  return time(latest.quality.testedAt) > time(current);
}

/** Customer-facing water test. Internal documents and raw OCR text are never returned. */
export function shopWaterQuality(biz: Rec): RiverWaterQuality | null {
  const w = rec(biz.waterQuality);
  const stored = w ? storedQuality(w) : null;
  const requirements = Array.isArray(biz.partnerRequirements) ? biz.partnerRequirements : [];
  const tests = requirements.map(rec)
    .filter((e): e is Rec => !!e && isWaterTest(e) &&
      e.deleted !== true && e.isDeleted !== true)
    .map(nativeTest);

  const rank = (t: NativeTest): number => {
    if (t.uploadedAt) return time(t.uploadedAt);
    return time(t.labDate || t.quality.testedAt);
  };
  const latest = tests.filter((t) => t.passed)
    .sort((a, b) => {
      const x = rank(a);
      const y = rank(b);
      return x === y ? 0 : y > x ? 1 : -1;
    })[0];

  if (!stored) return latest ? latest.quality : null;
  if (!latest) {
    const linked = stored.certificateUrl ?
      tests.find((t) => t.quality.certificateUrl === stored.certificateUrl) : undefined;
    return merge(stored, linked);
  }

  if (stored.certificateUrl) {
    const linked = tests.find((t) => t.quality.certificateUrl === stored.certificateUrl);
    if (linked) {
      if (latest !== linked && rank(latest) > rank(linked)) return latest.quality;
      return merge(stored, linked);
    }
    const storedDate = stored.reportedAt || stored.testedAt;
    const latestDate = latest.labDate || latest.uploadedAt;
    if (storedDate && latestDate && time(latestDate) > time(storedDate)) {
      return latest.quality;
    }
    return merge(stored, undefined);
  }

  if (storedDateIsNewer(stored, latest)) {
    return latest.quality;
  }
  if (stored.passed === false) return merge(stored, undefined);
  return merge(stored, latest);
}
