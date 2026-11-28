import { randomUUID } from "node:crypto";
import type { Request, Response } from "express";
import { pino, type Logger } from "pino";
import { pinoHttp } from "pino-http";
import type { LogLevel } from "./config";

export type { Logger };

export function createLogger(level: LogLevel): Logger {
  return pino({
    level,
    base: { service: "zenith-api" },
    // Tokens and cookies never reach the logs.
    redact: ["req.headers.authorization", "req.headers.cookie", 'res.headers["set-cookie"]'],
  });
}

/** A caller's X-Request-Id is kept only if it is a safe token; otherwise a new one is generated. */
const REQUEST_ID = /^[A-Za-z0-9._-]{8,128}$/;

/** One log line per request, with a request id that is also returned in X-Request-Id and in errors. */
export function requestLogger(logger: Logger) {
  return pinoHttp<Request, Response>({
    logger,
    genReqId(req, res) {
      const incoming = req.headers["x-request-id"];
      const id =
        typeof incoming === "string" && REQUEST_ID.test(incoming) ? incoming : randomUUID();
      res.setHeader("X-Request-Id", id);
      return id;
    },
    autoLogging: { ignore: (req) => req.url === "/healthz" || req.url === "/readyz" },
    customProps: (req) =>
      req.auth === undefined ? {} : { merchant_id: req.auth.merchantId, role: req.auth.role },
  });
}
