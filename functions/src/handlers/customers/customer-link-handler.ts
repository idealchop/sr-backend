import { Request, Response } from "express";
import { CustomerLinkService } from "../../services/customers/customer-link-service";
import { logAuditEvent, logger } from "../../services/observability/logging/logger";

function fail(res: Response, e: unknown, what: string) {
  if ((e as Error)?.message === "NOT_FOUND") {
    return res.status(404).json({ error: "Customer not found" });
  }
  logger.error(`customer link ${what} failed`, e);
  return res.status(500).json({ error: "Server error" });
}

/** GET /businesses/:businessId/customers/:customerId/link */
export const getCustomerLink = async (req: Request, res: Response) => {
  const { businessId, customerId } = req.params;
  try {
    res.set("Cache-Control", "no-store");
    return res.json({ data: await CustomerLinkService.get(businessId, customerId) });
  } catch (e) {
    return fail(res, e, "get");
  }
};

/** POST /businesses/:businessId/customers/:customerId/link — create or regenerate. */
export const issueCustomerLink = async (req: Request, res: Response) => {
  const { businessId, customerId } = req.params;
  const user = (req as any).user;
  try {
    const data = await CustomerLinkService.issue(businessId, customerId, user?.uid);
    await logAuditEvent(
      "CUSTOMER_LINK_ISSUED",
      { businessId, customerId, userId: user?.uid },
      null,
      null,
    );
    res.set("Cache-Control", "no-store");
    return res.status(201).json({ data });
  } catch (e) {
    return fail(res, e, "issue");
  }
};

/** DELETE /businesses/:businessId/customers/:customerId/link — revoke. */
export const revokeCustomerLink = async (req: Request, res: Response) => {
  const { businessId, customerId } = req.params;
  const user = (req as any).user;
  try {
    await CustomerLinkService.revoke(businessId, customerId);
    await logAuditEvent(
      "CUSTOMER_LINK_REVOKED",
      { businessId, customerId, userId: user?.uid },
      null,
      null,
    );
    return res.json({ data: { active: false } });
  } catch (e) {
    return fail(res, e, "revoke");
  }
};
