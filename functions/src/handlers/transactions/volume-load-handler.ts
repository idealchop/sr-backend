import { Request, Response } from "express";
import { logger } from "../../services/observability/logging/logger";
import { InsufficientStockError } from "../../services/inventory/inventory-service";
import { ContainerDailyLimitError } from "../../services/subscriptions/container-daily-limit-service";
import {
  assignFromVolumeLoad,
  cancelVolumeLoad,
  createVolumeLoad,
  getVolumeLoad,
  listVolumeLoads,
  logVolumeLoadReturn,
  VolumeLoadError,
} from "../../services/transactions/volume-load-service";

function actorOf(req: Request): { uid?: string; name?: string } {
  const user = (req as { user?: { uid?: string; name?: unknown; displayName?: unknown } }).user;
  const name =
    typeof user?.name === "string" ?
      user.name :
      typeof user?.displayName === "string" ?
        user.displayName :
        undefined;
  return { uid: user?.uid, name };
}

function fail(res: Response, error: unknown, what: string) {
  if (error instanceof VolumeLoadError) {
    return res.status(error.statusCode).json({ error: error.code, message: error.message });
  }
  if (error instanceof InsufficientStockError) {
    return res.status(400).json({
      error: "INSUFFICIENT_STOCK",
      message: error.message,
      items: error.items,
    });
  }
  if (error instanceof ContainerDailyLimitError) {
    return res.status(403).json({
      error: "CONTAINER_DAILY_LIMIT_EXCEEDED",
      message: error.message,
      used: error.used,
      cap: error.cap,
      adding: error.adding,
    });
  }
  logger.error(`Volume load: ${what} failed`, error);
  return res.status(500).json({ error: `Failed to ${what}` });
}

export const volumeLoadHandler = {
  async list(req: Request, res: Response) {
    try {
      const { limit, status, startDate, endDate } = req.query;
      const data = await listVolumeLoads(req.params.businessId, {
        limit: limit ? parseInt(String(limit), 10) : undefined,
        status: typeof status === "string" ? status : undefined,
        startDate: typeof startDate === "string" ? startDate : undefined,
        endDate: typeof endDate === "string" ? endDate : undefined,
      });
      res.json({ data });
    } catch (error) {
      fail(res, error, "list volume loads");
    }
  },

  async get(req: Request, res: Response) {
    try {
      const load = await getVolumeLoad(req.params.businessId, req.params.loadId);
      if (!load) return res.status(404).json({ error: "NOT_FOUND" });
      res.json({ data: load });
    } catch (error) {
      fail(res, error, "get volume load");
    }
  },

  async create(req: Request, res: Response) {
    try {
      const load = await createVolumeLoad(req.params.businessId, req.body ?? {}, actorOf(req));
      res.status(201).json({ data: load });
    } catch (error) {
      fail(res, error, "create volume load");
    }
  },

  async assign(req: Request, res: Response) {
    try {
      const out = await assignFromVolumeLoad(
        req.params.businessId,
        req.params.loadId,
        req.body ?? {},
        actorOf(req),
      );
      res.status(201).json({ data: out });
    } catch (error) {
      fail(res, error, "assign from volume load");
    }
  },

  async logReturn(req: Request, res: Response) {
    try {
      const load = await logVolumeLoadReturn(
        req.params.businessId,
        req.params.loadId,
        req.body ?? {},
        actorOf(req),
      );
      res.status(201).json({ data: load });
    } catch (error) {
      fail(res, error, "log volume load return");
    }
  },

  async cancel(req: Request, res: Response) {
    try {
      const load = await cancelVolumeLoad(req.params.businessId, req.params.loadId);
      res.json({ data: load });
    } catch (error) {
      fail(res, error, "cancel volume load");
    }
  },
};
