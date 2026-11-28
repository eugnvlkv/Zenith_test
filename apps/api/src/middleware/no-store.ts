import type { RequestHandler } from "express";

/** Tenant data must never be stored by browsers or shared caches. A route may override this explicitly. */
export const noStore: RequestHandler = (_req, res, next) => {
  res.set("Cache-Control", "no-store");
  next();
};
