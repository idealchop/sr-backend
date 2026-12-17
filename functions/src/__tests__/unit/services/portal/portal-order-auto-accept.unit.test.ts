import { describe, expect, it } from "vitest";
import { isAutoAcceptEligible } from "../../../../services/portal/portal-order-auto-accept";

describe("isAutoAcceptEligible", () => {
  it("accepts station QR delivery orders", () => {
    expect(isAutoAcceptEligible({
      submissionType: "PLACE_ORDER",
      payload: { type: "delivery" },
      metadata: { portalOrderKind: "delivery" },
    } as any)).toBe(true);
  });

  it("accepts customer link (/suki) orders", () => {
    expect(isAutoAcceptEligible({
      submissionType: "PLACE_ORDER",
      payload: { type: "delivery" },
      metadata: { sourceChannel: "customer_link", portalOrderKind: "delivery" },
    } as any)).toBe(true);
  });

  it("leaves counter walk-ins for staff", () => {
    expect(isAutoAcceptEligible({
      submissionType: "PLACE_ORDER",
      payload: { type: "walkin" },
      metadata: { portalOrderKind: "walkin" },
    } as any)).toBe(false);
  });

  it("leaves River Mobile and community orders for staff", () => {
    for (const sourceChannel of ["river_mobile", "community_messenger"]) {
      expect(isAutoAcceptEligible({
        submissionType: "PLACE_ORDER",
        payload: { type: "delivery" },
        metadata: { sourceChannel },
      } as any)).toBe(false);
    }
  });

  it("ignores non-order submissions (payments, completion, profile)", () => {
    for (const submissionType of [
      "PORTAL_PAY_BALANCE", "MARK_TX_COMPLETE", "PROFILE_UPDATE", "REQUEST_COLLECTION",
    ]) {
      expect(isAutoAcceptEligible({ submissionType, payload: {}, metadata: {} } as any))
        .toBe(false);
    }
  });
});
