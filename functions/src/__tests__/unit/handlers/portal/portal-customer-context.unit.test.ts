import { describe, expect, it, vi, beforeEach } from "vitest";

const queried: string[] = [];
let failComposite = false;

function chain(name: string): any {
  let wheres = 0;
  const q: any = {
    where: () => ((wheres += 1), q),
    orderBy: () => q,
    limit: () => q,
    get: async () => {
      queried.push(name);
      const filters = wheres;
      wheres = 0;
      if (name === "transactions" && failComposite && filters > 1) {
        throw Object.assign(new Error("9 FAILED_PRECONDITION: The query requires an index."), { code: 9 });
      }
      if (name === "transactions") {
        return { docs: [
          { id: "tx1", data: () => ({ referenceId: "TX-1", deliveryStatus: "pending", createdAt: "2026-12-01" }) },
          { id: "tx2", data: () => ({ referenceId: "TX-2", deliveryStatus: "completed", createdAt: "2026-12-02" }) },
          { id: "tx3", data: () => ({ referenceId: "TX-3", deliveryStatus: "in-transit", createdAt: "2026-12-03" }) },
        ].slice(0, failComposite ? 3 : 1) };
      }
      return { docs: [] };
    },
  };
  return q;
}

vi.mock("../../../../config/firebase-admin", () => ({
  FieldValue: { serverTimestamp: vi.fn() },
  db: {
    collection: () => ({
      doc: () => ({
        get: async () => ({ exists: true, data: () => ({ businessName: "Station" }) }),
        collection: (name: string) => chain(name),
      }),
    }),
  },
}));

vi.mock("../../../../services/customers/qr-customer-service", () => ({
  QrCustomerService: { assertValidPortalToken: vi.fn() },
}));
vi.mock("../../../../services/products/product-service", () => ({
  ProductService: { ensureSeeded: vi.fn(async () => []) },
}));
vi.mock("../../../../services/products/product-icon-service", () => ({
  loadMergedProductIcons: vi.fn(async () => ({})),
}));

import { QrCustomerService } from "../../../../services/customers/qr-customer-service";
import { getPortalCustomerContext } from "../../../../handlers/portal/portal-public-handler";

function run(query: Record<string, string>) {
  const res: any = { statusCode: 200, body: null };
  res.status = (c: number) => ((res.statusCode = c), res);
  res.json = (b: unknown) => ((res.body = b), res);
  const req: any = { query, get: () => "localhost", protocol: "https" };
  return getPortalCustomerContext(req, res).then(() => res);
}

describe("GET /public/portal/customer", () => {
  beforeEach(() => {
    queried.length = 0;
    failComposite = false;
    vi.clearAllMocks();
  });

  it("does not return active orders for a bare customerId (no token)", async () => {
    const res = await run({ b: "biz", c: "cust" });
    expect(res.statusCode).toBe(200);
    expect(res.body.data.activeTransactions).toEqual([]);
    expect(queried).not.toContain("transactions");
    expect(QrCustomerService.assertValidPortalToken).not.toHaveBeenCalled();
  });

  it("returns active orders for a verified customer (c + valid t)", async () => {
    vi.mocked(QrCustomerService.assertValidPortalToken).mockResolvedValue({
      id: "cust",
      name: "Ana Cruz",
      status: "active",
    } as any);
    const res = await run({ b: "biz", c: "cust", t: "tok" });
    expect(res.statusCode).toBe(200);
    expect(res.body.data.activeTransactions).toHaveLength(1);
    expect(res.body.data.firstName).toBe("Ana");
  });

  it("rejects an invalid token with 401 and no orders", async () => {
    vi.mocked(QrCustomerService.assertValidPortalToken).mockRejectedValue(new Error("INVALID_TOKEN"));
    const res = await run({ b: "biz", c: "cust", t: "bad" });
    expect(res.statusCode).toBe(401);
    expect(queried).not.toContain("transactions");
  });

  it("falls back to a capped read when the composite index is missing", async () => {
    failComposite = true;
    vi.mocked(QrCustomerService.assertValidPortalToken).mockResolvedValue({
      id: "cust",
      name: "Ana Cruz",
      status: "active",
    } as any);
    const res = await run({ b: "biz", c: "cust", t: "tok" });
    expect(res.statusCode).toBe(200);
    expect(res.body.data.activeTransactions.map((t: any) => t.referenceId)).toEqual(["TX-3", "TX-1"]);
  });
});
