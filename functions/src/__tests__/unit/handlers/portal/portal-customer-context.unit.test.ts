import { describe, expect, it, vi, beforeEach } from "vitest";

const queried: string[] = [];

function chain(name: string): any {
  const q: any = {
    where: () => q,
    orderBy: () => q,
    limit: () => q,
    get: async () => {
      queried.push(name);
      if (name === "transactions") {
        return { docs: [{ id: "tx1", data: () => ({ referenceId: "TX-1", deliveryStatus: "pending" }) }] };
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
});
