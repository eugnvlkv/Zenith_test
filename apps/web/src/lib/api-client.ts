import * as z from "zod/mini";

/** Everything that can go wrong with one API call. Errors are values: the client never throws. */
export type ApiError =
  | { readonly kind: "network" }
  | { readonly kind: "timeout" }
  | { readonly kind: "http"; readonly status: number; readonly retryAfterSec: number | null }
  | { readonly kind: "invalid_response"; readonly detail: string };

export type Result<T> =
  { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: ApiError };

/**
 * The outcome is unknown, or the server is busy: send the SAME request again, with the same
 * Idempotency-Key, so a request that did commit is answered from its stored response. The API answers
 * 409 with Retry-After while the same subscriber's earlier request still holds the lock.
 */
export function isRetryable(error: ApiError): boolean {
  switch (error.kind) {
    case "network":
    case "timeout":
      return true;
    case "http":
      return (
        error.status >= 500 ||
        error.status === 429 ||
        (error.status === 409 && error.retryAfterSec !== null)
      );
    case "invalid_response":
      return false;
  }
}

/**
 * The page's picture of the server is out of date (the attempt expired or was decided elsewhere, the
 * subscription changed, a response it cannot read): re-read the server instead of repeating the request.
 */
export function needsResync(error: ApiError): boolean {
  switch (error.kind) {
    case "invalid_response":
      return true;
    case "http":
      return error.status === 422 || (error.status === 409 && error.retryAfterSec === null);
    case "network":
    case "timeout":
      return false;
  }
}

export interface RequestOptions<T> {
  readonly method?: "GET" | "POST";
  readonly body?: unknown;
  /** Every 2xx body is checked against the shared contract before the page uses it. */
  readonly schema: z.ZodMiniType<T>;
  readonly signal?: AbortSignal;
  readonly idempotencyKey?: string;
}

export type ApiClient = <T>(path: string, options: RequestOptions<T>) => Promise<Result<T>>;

export interface ApiClientDeps {
  /** Read on every call, so a new token is used at once. */
  readonly getToken: () => string | null;
  /** Called on a 401: the token expired or is invalid. */
  readonly onUnauthorized?: () => void;
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
}

export function createApiClient(deps: ApiClientDeps): ApiClient {
  const send = deps.fetch ?? ((input, init) => fetch(input, init));
  const timeoutMs = deps.timeoutMs ?? 10_000;

  return async <T>(path: string, options: RequestOptions<T>): Promise<Result<T>> => {
    const headers: Record<string, string> = { accept: "application/json" };
    const token = deps.getToken();
    if (token !== null) headers.authorization = `Bearer ${token}`;
    if (options.idempotencyKey !== undefined) headers["idempotency-key"] = options.idempotencyKey;
    const hasBody = options.body !== undefined;
    if (hasBody) headers["content-type"] = "application/json";

    // One controller for both ways a request ends early: our deadline, or the caller cancelling it.
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    const cancel = () => controller.abort();
    if (options.signal?.aborted === true) controller.abort();
    options.signal?.addEventListener("abort", cancel, { once: true });

    try {
      const response = await send(path, {
        method: options.method ?? "GET",
        headers,
        body: hasBody ? JSON.stringify(options.body) : null,
        signal: controller.signal,
        cache: "no-store",
        credentials: "omit",
      });
      if (!response.ok) {
        if (response.status === 401) deps.onUnauthorized?.();
        const retryAfterSec = retryAfterSeconds(response.headers.get("retry-after"));
        return { ok: false, error: { kind: "http", status: response.status, retryAfterSec } };
      }
      return parse(options.schema, await response.json());
    } catch (error) {
      if (timedOut) return { ok: false, error: { kind: "timeout" } };
      if (error instanceof SyntaxError) {
        return { ok: false, error: { kind: "invalid_response", detail: "the body is not JSON" } };
      }
      return { ok: false, error: { kind: "network" } };
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", cancel);
    }
  };
}

function parse<T>(schema: z.ZodMiniType<T>, body: unknown): Result<T> {
  const parsed = schema.safeParse(body);
  if (parsed.success) return { ok: true, value: parsed.data };
  // A tolerant reader. The shared schemas are strict because they pin the API's own output in its tests;
  // a field this page does not know yet (a newer API during a rolling deploy) must not break the page.
  // Every known field has still been checked: zod reports all issues, not just the first.
  if (parsed.error.issues.every((issue) => issue.code === "unrecognized_keys")) {
    return { ok: true, value: body as T };
  }
  return { ok: false, error: { kind: "invalid_response", detail: z.prettifyError(parsed.error) } };
}

/** Retry-After is either seconds or an HTTP date. */
function retryAfterSeconds(value: string | null): number | null {
  if (value === null || value.trim() === "") return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds);
  const date = Date.parse(value);
  return Number.isNaN(date) ? null : Math.max(0, Math.ceil((date - Date.now()) / 1000));
}
