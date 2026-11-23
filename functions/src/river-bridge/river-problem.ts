/** application/problem+json via the bridge-kit `problem()` shape. Auth failures stay generic. */
import type { Response } from "express";
import { problem } from "./bridge-kit/problems";

export class RiverHttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly title?: string,
    readonly detail?: string,
  ) {
    super(code);
    this.name = "RiverHttpError";
  }
}

export function sendProblem(
  res: Response,
  status: number,
  code: string,
  title?: string,
  extra: Record<string, unknown> = {},
): Response {
  return res
    .status(status)
    .type("application/problem+json")
    .json({ ...problem(status, code, title), ...extra });
}

export function sendRiverError(res: Response, err: RiverHttpError): Response {
  const extra = err.detail ? { detail: err.detail } : {};
  return sendProblem(res, err.status, err.code, err.title, extra);
}
