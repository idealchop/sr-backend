import { describe, expect, it, vi, beforeEach } from "vitest";

vi.mock("../../../../config/firebase-admin", () => ({
  db: { collection: vi.fn(), runTransaction: vi.fn() },
  FieldValue: { delete: vi.fn(() => "__delete__"), serverTimestamp: vi.fn(() => "__ts__") },
}));

vi.mock("../../../../services/customers/customer-service", () => ({
  CustomerService: { getCustomer: vi.fn() },
}));

import { db } from "../../../../config/firebase-admin";
import { CustomerService } from "../../../../services/customers/customer-service";
import {
  CustomerLinkService,
  customerLinkMatches,
  hashCustomerLinkToken,
  isCustomerLinkTokenShape,
} from "../../../../services/customers/customer-link-service";
import { QrCustomerService } from "../../../../services/customers/qr-customer-service";

const TOKEN = "a".repeat(43);

function docMock(data: Record<string, unknown> | undefined, id = "x") {
  return { get: vi.fn().mockResolvedValue({ exists: !!data, id, data: () => data }) };
}

describe("customer link token helpers", () => {
  it("accepts only base64url tokens of a sane length", () => {
    expect(isCustomerLinkTokenShape(TOKEN)).toBe(true);
    expect(isCustomerLinkTokenShape("short")).toBe(false);
    expect(isCustomerLinkTokenShape(`${"a".repeat(42)}/`)).toBe(false);
    expect(isCustomerLinkTokenShape(undefined)).toBe(false);
  });

  it("matches the stored hash only", () => {
    const hash = hashCustomerLinkToken(TOKEN);
    expect(customerLinkMatches({ customerLink: { hash, createdAt: "" } }, TOKEN)).toBe(true);
    expect(customerLinkMatches({ customerLink: { hash, createdAt: "" } }, "b".repeat(43))).toBe(false);
    expect(customerLinkMatches({}, TOKEN)).toBe(false);
  });
});

describe("CustomerLinkService.resolve", () => {
  beforeEach(() => vi.clearAllMocks());

  function wire(link: Record<string, unknown> | undefined, customer: Record<string, unknown> | undefined) {
    vi.mocked(db.collection).mockImplementation(((name: string) => {
      if (name === "customer_links") return { doc: () => docMock(link) };
      return {
        doc: () => ({ collection: () => ({ doc: () => docMock(customer, "c1") }) }),
      };
    }) as any);
  }

  it("resolves an active link to its customer", async () => {
    const hash = hashCustomerLinkToken(TOKEN);
    wire(
      { businessId: "b1", customerId: "c1", status: "active", token: TOKEN },
      { name: "Ana", status: "active", customerLink: { hash } },
    );
    const r = await CustomerLinkService.resolve(TOKEN);
    expect(r.businessId).toBe("b1");
    expect(r.customerId).toBe("c1");
    expect(r.customer.name).toBe("Ana");
  });

  it("rejects revoked links and rotated customer hashes", async () => {
    const hash = hashCustomerLinkToken(TOKEN);
    wire({ businessId: "b1", customerId: "c1", status: "revoked" }, { customerLink: { hash } });
    await expect(CustomerLinkService.resolve(TOKEN)).rejects.toThrow("INVALID_TOKEN");
    wire(
      { businessId: "b1", customerId: "c1", status: "active" },
      { customerLink: { hash: "0".repeat(64) } },
    );
    await expect(CustomerLinkService.resolve(TOKEN)).rejects.toThrow("INVALID_TOKEN");
  });

  it("rejects malformed tokens without reading Firestore", async () => {
    await expect(CustomerLinkService.resolve("nope")).rejects.toThrow("INVALID_TOKEN");
    expect(db.collection).not.toHaveBeenCalled();
  });
});

describe("QrCustomerService.assertValidPortalToken", () => {
  it("accepts the customer link token as well as the QR token", async () => {
    const hash = hashCustomerLinkToken(TOKEN);
    vi.mocked(CustomerService.getCustomer).mockResolvedValue({
      status: "active",
      qrToken: "qr-123",
      customerLink: { hash, createdAt: "" },
    } as any);
    await expect(QrCustomerService.assertValidPortalToken("b", "c", TOKEN)).resolves.toBeTruthy();
    await expect(QrCustomerService.assertValidPortalToken("b", "c", "qr-123")).resolves.toBeTruthy();
    await expect(QrCustomerService.assertValidPortalToken("b", "c", "b".repeat(43)))
      .rejects.toThrow("INVALID_TOKEN");
  });
});
