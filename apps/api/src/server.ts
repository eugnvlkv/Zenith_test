import { buildApp } from "./app";
import { ConfigError, loadConfig, type AppConfig } from "./config";
import { bindPool, createDatabase } from "./db";
import { createLogger } from "./logger";

const SHUTDOWN_TIMEOUT_MS = 10_000;

function readConfig(): AppConfig {
  try {
    return loadConfig(process.env);
  } catch (err) {
    if (!(err instanceof ConfigError)) throw err;
    console.error(err.message); // the logger does not exist yet; the message never contains values
    process.exit(1);
  }
}

const config = readConfig();
const logger = createLogger(config.logLevel);
const db = createDatabase(config.db, logger);
bindPool(db.pool); // the Part 1 orders module imports the pool directly
const lifecycle = { draining: false };
const app = buildApp({ config, logger, db, lifecycle });

const server = app.listen(config.port, (err) => {
  if (err !== undefined) {
    logger.fatal({ err }, "failed to start");
    process.exit(1);
  }
  logger.info({ port: config.port }, "api listening");
});
server.requestTimeout = 30_000;

let shuttingDown = false;

/** Stop taking traffic, finish in-flight requests, close the pool, exit. Forced after a timeout. */
function shutdown(reason: string, exitCode: number): void {
  if (shuttingDown) return;
  shuttingDown = true;
  lifecycle.draining = true;
  logger.info({ reason }, "shutting down");

  const force = setTimeout(() => {
    logger.error("shutdown timed out, closing open connections");
    server.closeAllConnections();
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS);
  force.unref();

  server.close(() => {
    db.close()
      .catch((err: unknown) => logger.error({ err }, "failed to close the database pool"))
      .finally(() => process.exit(exitCode));
  });
}

process.on("SIGTERM", () => shutdown("SIGTERM", 0));
process.on("SIGINT", () => shutdown("SIGINT", 0));
// Crash-only: after an unexpected error the process state is unknown, so exit and let it restart.
process.on("unhandledRejection", (err) => {
  logger.fatal({ err }, "unhandled rejection");
  shutdown("unhandledRejection", 1);
});
process.on("uncaughtException", (err) => {
  logger.fatal({ err }, "uncaught exception");
  shutdown("uncaughtException", 1);
});
