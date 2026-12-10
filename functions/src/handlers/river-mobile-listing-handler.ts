import type { Request, Response } from "express";
import { db } from "../config/firebase-admin";
import { logger } from "../services/observability/logging/logger";
import { checkBusinessAccess } from "../utils/auth-utils";
import { resolveRiverRuntimeConfig } from "../river-bridge/river-config";
import {
  RiverListingError,
  riverListingState,
  setRiverListing,
} from "../river-bridge/river-listing-service";

/** Owner-only. 404 where the River Partner API is off (prod until it is switched on). */
async function ownerGate(
  req: Request,
  res: Response,
): Promise<{ uid: string; businessId: string } | null> {
  if (!resolveRiverRuntimeConfig().enabled) {
    res.status(404).json({ error: "NOT_AVAILABLE" });
    return null;
  }
  const { businessId } = req.params;
  const user = (req as { user?: { uid?: string } }).user;
  if (!user?.uid || !businessId) {
    res.status(401).json({ error: "Unauthorized" });
    return null;
  }
  const { hasAccess, role } = await checkBusinessAccess(user.uid, businessId);
  if (!hasAccess || role !== "owner") {
    res.status(403).json({ error: "Forbidden" });
    return null;
  }
  return { uid: user.uid, businessId };
}

/** GET /business/:businessId/river-mobile — listing switch state. */
export async function getRiverMobileListingHandler(req: Request, res: Response): Promise<void> {
  try {
    const gate = await ownerGate(req, res);
    if (!gate) return;
    const snap = await db.collection("businesses").doc(gate.businessId).get();
    if (!snap.exists) {
      res.status(404).json({ error: "NOT_FOUND" });
      return;
    }
    res.json({ data: riverListingState(snap.data()) });
  } catch (error) {
    logger.error("getRiverMobileListingHandler failed", error);
    res.status(500).json({ error: "Failed to load River Mobile listing" });
  }
}

/** PUT /business/:businessId/river-mobile { listed } — needs the map pin and address to list. */
export async function putRiverMobileListingHandler(req: Request, res: Response): Promise<void> {
  try {
    const gate = await ownerGate(req, res);
    if (!gate) return;
    const listed = (req.body ?? {}).listed;
    if (typeof listed !== "boolean") {
      res.status(400).json({ error: "INVALID_REQUEST" });
      return;
    }
    const data = await setRiverListing(db, gate.businessId, listed, gate.uid);
    res.json({ data });
  } catch (error) {
    if (error instanceof RiverListingError) {
      res.status(error.code === "NOT_FOUND" ? 404 : 409).json({ error: error.code });
      return;
    }
    logger.error("putRiverMobileListingHandler failed", error);
    res.status(500).json({ error: "Failed to update River Mobile listing" });
  }
}
