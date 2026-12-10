import { beforeEach, describe, expect, it, vi } from "vitest";

const { addMock, quotaMock, beyondMock } = vi.hoisted(() => ({
  addMock: vi.fn(),
  quotaMock: vi.fn(),
  beyondMock: vi.fn(),
}));

vi.mock("../../../../config/firebase-admin", () => ({
  db: {
    collection: vi.fn(() => ({
      doc: vi.fn(() => ({
        collection: vi.fn(() => ({ add: addMock })),
        get: vi.fn().mockResolvedValue({ exists: false, data: () => undefined }),
      })),
    })),
  },
  FieldValue: { serverTimestamp: vi.fn(() => "ts") },
  Timestamp: { now: vi.fn(() => "now") },
}));

vi.mock("../../../../services/portal/online-order-limit-service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../../services/portal/online-order-limit-service")>();
  return {
    ...actual,
    OnlineOrderLimitService: {
      resolveOnlineOrdersQuota: quotaMock,
      willCreateBeyondOnlineOrderLimit: beyondMock,
    },
  };
});

vi.mock("../../../../services/observability/logging/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn() },
}));
vi.mock("../../../../services/notifications/new-order-push-service", () => ({
  sendNewOrderPushForSubmission: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../../../../services/notifications/new-order-owner-email-service", () => ({
  sendNewOrderOwnerEmailForSubmission: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../../../../services/portal/portal-order-received-notifier", () => ({
  maybeSendPortalOrderReceivedEmail: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../../../../services/customers/customer-service", () => ({
  CustomerService: { getCustomer: vi.fn().mockResolvedValue(null) },
}));

import { RawSubmissionService } from "../../../../services/portal/raw-submission-service";

const payload = { type: "delivery", refillItems: [{ type: "Mineral", qty: 2, unitPrice: 25 }] } as never;

describe("createPending — River Mobile orders on Partner (plan code free)", () => {
  beforeEach(() => {
    addMock.mockReset().mockResolvedValue({ id: "sub-1" });
    // Partner/free: QR portal not included (quota max 0).
    quotaMock.mockReset().mockResolvedValue({ max: 0, frequency: "daily" });
    beyondMock.mockReset().mockResolvedValue(true);
  });

  it("still rejects a QR portal order on the free plan", async () => {
    await expect(
      RawSubmissionService.createPending("biz-1", "cust-1", "PLACE_ORDER", payload, { legalAgreed: true }),
    ).rejects.toMatchObject({ code: "ONLINE_ORDER_LIMIT_EXCEEDED" });
    expect(addMock).not.toHaveBeenCalled();
  });

  it("accepts a River Mobile order without the portal gate or the over-cap flag", async () => {
    const out = await RawSubmissionService.createPending("biz-1", "cust-1", "PLACE_ORDER", payload, {
      legalAgreed: true,
      extraMetadata: { sourceChannel: "river_mobile", riverOrderId: "ro_1", riverCustomerRef: "ref_12345678" },
    });
    expect(out.id).toBe("sub-1");
    expect(quotaMock).not.toHaveBeenCalled();
    expect(beyondMock).not.toHaveBeenCalled();
    const doc = addMock.mock.calls[0][0];
    expect(doc.status).toBe("pending_review");
    expect(doc.metadata.sourceChannel).toBe("river_mobile");
    expect(doc.metadata.overOnlineOrderLimit).toBeUndefined();
  });
});
