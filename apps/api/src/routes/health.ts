import { Router } from "express";
import type { AppDeps } from "../app";
import { problems } from "../http/errors";

/** Liveness and readiness probes: no authentication and no request log lines. */
export function healthRouter(deps: Pick<AppDeps, "db" | "lifecycle">): Router {
  const router = Router();

  // Liveness: the process is up.
  router.get("/healthz", (_req, res) => {
    res.json({ status: "ok" });
  });

  // Readiness: the process can serve traffic right now.
  router.get("/readyz", async (_req, res) => {
    // While shutting down, the load balancer must stop sending new requests.
    if (deps.lifecycle.draining) throw problems.serviceUnavailable();
    try {
      await deps.db.ping();
    } catch (cause) {
      throw problems.serviceUnavailable(cause);
    }
    res.json({ status: "ready" });
  });

  return router;
}
