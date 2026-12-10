import express from "express";
import {
  listCustomers,
  getCustomer,
  getCustomerStats,
  addCustomer,
  updateCustomer,
  deleteCustomer,
  getSingleCustomerStats,
  claimNearbyDormantCustomer,
} from "../handlers/customer-handler";
import { acceptContainerCustodyAgreement } from "../handlers/customers/container-custody-handler";
import { syncPossessionFromOrders } from "../handlers/customers/sync-possession-from-orders-handler";
import { statementShareHandler } from "../handlers/customers/statement-share-handler";
import {
  getCustomerLink,
  issueCustomerLink,
  revokeCustomerLink,
} from "../handlers/customers/customer-link-handler";
import { validateFirebaseIdToken } from "../middleware/auth-middleware";
import {
  requireNonRiderSeat,
  validateBusinessAccess,
} from "../middleware/business-middleware";

const router = express.Router({ mergeParams: true }); // eslint-disable-line new-cap

// Mounted at /businesses/:businessId/customers
router.get("/", validateFirebaseIdToken, validateBusinessAccess, listCustomers);
router.get(
  "/stats",
  validateFirebaseIdToken,
  validateBusinessAccess,
  getCustomerStats,
);
router.post(
  "/statement-share",
  validateFirebaseIdToken,
  validateBusinessAccess,
  statementShareHandler.createStatementShare,
);
router.get(
  "/:customerId/stats",
  validateFirebaseIdToken,
  validateBusinessAccess,
  getSingleCustomerStats,
);
router.get(
  "/:customerId",
  validateFirebaseIdToken,
  validateBusinessAccess,
  getCustomer,
);
router.post("/", validateFirebaseIdToken, validateBusinessAccess, addCustomer);
router.patch(
  "/:customerId",
  validateFirebaseIdToken,
  validateBusinessAccess,
  updateCustomer,
);
router.post(
  "/:customerId/container-custody-agreement/accept",
  validateFirebaseIdToken,
  validateBusinessAccess,
  acceptContainerCustodyAgreement,
);
router.post(
  "/:customerId/possession/sync-from-orders",
  validateFirebaseIdToken,
  validateBusinessAccess,
  syncPossessionFromOrders,
);
router.post(
  "/:customerId/claim-nearby-dormant",
  validateFirebaseIdToken,
  validateBusinessAccess,
  claimNearbyDormantCustomer,
);
// Dedicated customer order link (owner/staff; riders cannot mint links).
router.get(
  "/:customerId/link",
  validateFirebaseIdToken,
  validateBusinessAccess,
  requireNonRiderSeat,
  getCustomerLink,
);
router.post(
  "/:customerId/link",
  validateFirebaseIdToken,
  validateBusinessAccess,
  requireNonRiderSeat,
  issueCustomerLink,
);
router.delete(
  "/:customerId/link",
  validateFirebaseIdToken,
  validateBusinessAccess,
  requireNonRiderSeat,
  revokeCustomerLink,
);
router.delete(
  "/:customerId",
  validateFirebaseIdToken,
  validateBusinessAccess,
  requireNonRiderSeat,
  deleteCustomer,
);

export default router;
