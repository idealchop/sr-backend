import express from "express";
import { volumeLoadHandler } from "../handlers/transactions/volume-load-handler";
import { validateFirebaseIdToken } from "../middleware/auth-middleware";
import {
  requireNonRiderSeat,
  validateBusinessAccess,
} from "../middleware/business-middleware";

const router = express.Router({ mergeParams: true }); // eslint-disable-line new-cap

// Mounted at /businesses/:businessId/volume-loads
router.get("/", validateFirebaseIdToken, validateBusinessAccess, volumeLoadHandler.list);
router.post("/", validateFirebaseIdToken, validateBusinessAccess, volumeLoadHandler.create);
router.get("/:loadId", validateFirebaseIdToken, validateBusinessAccess, volumeLoadHandler.get);
router.post(
  "/:loadId/assign",
  validateFirebaseIdToken,
  validateBusinessAccess,
  volumeLoadHandler.assign,
);
router.post(
  "/:loadId/returns",
  validateFirebaseIdToken,
  validateBusinessAccess,
  volumeLoadHandler.logReturn,
);
router.post(
  "/:loadId/cancel",
  validateFirebaseIdToken,
  validateBusinessAccess,
  requireNonRiderSeat,
  volumeLoadHandler.cancel,
);

export default router;
