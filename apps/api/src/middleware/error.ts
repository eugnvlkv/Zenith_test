import { PROBLEM_CONTENT_TYPE } from "@zenith/shared";
import type { ErrorRequestHandler, RequestHandler } from "express";
import * as z from "zod";
import { AppError, problems } from "../http/errors";

type LogLevel = "none" | "warn" | "error";

/** Maps anything thrown during a request to a problem response, and decides how loudly to log it. */
export function toProblem(err: unknown): { problem: AppError; log: LogLevel } {
  if (err instanceof AppError) return { problem: err, log: err.status >= 500 ? "error" : "none" };

  // Express's router could not decode a path parameter (bad percent-encoding, e.g. /cancellations/%E0):
  // a malformed id is a 404, like an unknown one.
  if (err instanceof URIError) return { problem: problems.notFound(), log: "none" };

  // zod/mini throws the core $ZodError, which is not an instance of the classic ZodError, so match the
  // shared base class. Only paths and messages are returned, never the submitted values.
  if (err instanceof z.core.$ZodError) {
    const errors = err.issues.map((issue) => ({
      path: issue.path.join("."),
      message: issue.message,
      code: issue.code,
    }));
    return {
      problem: new AppError({
        status: 400,
        code: "validation-error",
        title: "Bad Request",
        detail: "The request is not valid.",
        extensions: { errors },
      }),
      log: "none",
    };
  }

  switch (bodyParserErrorType(err)) {
    case "entity.parse.failed":
      return {
        problem: problems.badRequest("malformed-json", "The request body is not valid JSON."),
        log: "none",
      };
    case "entity.too.large":
      return {
        problem: new AppError({
          status: 413,
          code: "payload-too-large",
          title: "Content Too Large",
        }),
        log: "none",
      };
    case "charset.unsupported":
    case "encoding.unsupported":
      return { problem: problems.unsupportedMediaType(), log: "none" };
  }

  switch (pgErrorCode(err)) {
    case "55P03": // lock_not_available: lock_timeout expired while another request held the row
    case "40P01": // deadlock_detected: this transaction was rolled back
      return {
        problem: new AppError({
          status: 409,
          code: "request-in-progress",
          title: "Conflict",
          detail: "A concurrent request is in progress. Retry the same request.",
          headers: { "Retry-After": "1" },
        }),
        log: "warn",
      };
    case "57014": // query_canceled: statement_timeout, the database is overloaded
      return { problem: problems.serviceUnavailable(err), log: "warn" };
    case "22P02": // invalid_text_representation: input should have been validated before reaching SQL
      return { problem: problems.badRequest("invalid-input"), log: "warn" };
  }

  if (isDatabaseUnavailable(err)) {
    return { problem: problems.serviceUnavailable(err), log: "warn" };
  }

  // Anything else is a bug: the client gets a generic 500, the details go to the log with the request id.
  return {
    problem: new AppError({ status: 500, code: "internal", title: "Internal Server Error" }),
    log: "error",
  };
}

export function errorHandler(): ErrorRequestHandler {
  return (err, req, res, next) => {
    const { problem, log } = toProblem(err);
    if (log === "error") req.log.error({ err }, "request failed");
    else if (log === "warn") req.log.warn({ err }, problem.code);

    // Too late for a problem response: let Express close the connection.
    if (res.headersSent) {
      next(err);
      return;
    }
    res
      .status(problem.status)
      .set({
        ...problem.headers,
        "Content-Type": PROBLEM_CONTENT_TYPE,
        "Cache-Control": "no-store",
      })
      .send(
        JSON.stringify({
          type: "about:blank",
          title: problem.title,
          status: problem.status,
          code: problem.code,
          ...(problem.detail === undefined ? {} : { detail: problem.detail }),
          instance: req.originalUrl.split("?")[0],
          request_id: req.id,
          ...problem.extensions,
        }),
      );
  };
}

export const notFound: RequestHandler = () => {
  throw problems.notFound();
};

// The database is down, restarting, failing over or out of connections: a retryable 503, not a bug.
const DB_UNAVAILABLE_SQLSTATES = new Set([
  "57P01", // admin_shutdown
  "57P02", // crash_shutdown
  "57P03", // cannot_connect_now (starting up)
  "53300", // too_many_connections
]);
const DB_UNAVAILABLE_NODE_CODES = new Set(["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT"]);
const DB_UNAVAILABLE_MESSAGES = /timeout exceeded when trying to connect|Connection terminated/;

function isDatabaseUnavailable(err: unknown): boolean {
  const code = pgErrorCode(err);
  // Class 08 = connection exceptions, except 08P01 (protocol violation), which points to a bug.
  if (code.startsWith("08") && code !== "08P01") return true;
  if (DB_UNAVAILABLE_SQLSTATES.has(code) || DB_UNAVAILABLE_NODE_CODES.has(code)) return true;
  return err instanceof Error && DB_UNAVAILABLE_MESSAGES.test(err.message);
}

/** body-parser marks its errors with `type`; "" for anything else. */
function bodyParserErrorType(err: unknown): string {
  if (typeof err === "object" && err !== null && "type" in err && typeof err.type === "string") {
    return err.type;
  }
  return "";
}

/** The SQLSTATE of a node-postgres error; "" for anything else. */
function pgErrorCode(err: unknown): string {
  if (typeof err === "object" && err !== null && "code" in err && typeof err.code === "string") {
    return err.code;
  }
  return "";
}
