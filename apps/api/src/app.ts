import express, { type Express } from "express";
import helmet from "helmet";
import { authenticate } from "./auth/authenticate";
import type { AppConfig } from "./config";
import type { Database } from "./db";
import { requestLogger, type Logger } from "./logger";
import { errorHandler, notFound } from "./middleware/error";
import { noStore } from "./middleware/no-store";
import { devRouter } from "./routes/dev";
import { cancellationRouter } from "./routes/cancellation";
import { healthRouter } from "./routes/health";
import { ordersRouter } from "./routes/orders";

export interface AppDeps {
  config: AppConfig;
  logger: Logger;
  db: Database;
  /** Set on shutdown: /readyz answers 503 on connections still open while in-flight requests finish. */
  lifecycle: { draining: boolean };
}

/** Builds the Express app from its dependencies; tests call it with fakes, server.ts with the real ones. */
export function buildApp(deps: AppDeps): Express {
  const app = express();
  app.disable("x-powered-by");

  app.use(requestLogger(deps.logger)); // first: everything below has a request id
  // A JSON API never serves HTML or scripts: the strictest CSP is free.
  app.use(
    helmet({
      contentSecurityPolicy: { directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] } },
    }),
  );
  app.use(healthRouter(deps));
  app.use(["/v1", "/dev"], noStore);

  // Every /v1 route requires a verified token.
  const v1 = express.Router();
  v1.use(ordersRouter(deps)); // GET /v1/orders (Part 1)
  v1.use(cancellationRouter(deps)); // the cancellation-save flow (Part 2)
  app.use("/v1", authenticate(deps.config.auth), express.json({ limit: "16kb" }), v1);

  if (deps.config.devRoutes && deps.config.nodeEnv !== "production") {
    app.use("/dev", express.json({ limit: "4kb" }), devRouter(deps));
  }

  app.use(notFound);
  app.use(errorHandler());
  return app;
}
