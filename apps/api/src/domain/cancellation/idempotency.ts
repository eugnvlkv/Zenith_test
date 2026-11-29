import { createHash } from "node:crypto";
import * as z from "zod";

// Idempotency-Key handling, the pure part. The client sends one key per user intent and reuses it on every
// retry. The server stores the key with a fingerprint of the request and the response, in the same
// transaction as the effect: same key + same request = the stored response again; same key + another
// request = 422, never someone else's response.

const IdempotencyKeySchema = z.uuid().brand<"IdempotencyKey">();
export type IdempotencyKey = z.infer<typeof IdempotencyKeySchema>;

export interface StoredResponse {
  readonly status: number;
  readonly body: unknown;
}

export type IdempotencyDecision =
  | { readonly kind: "execute" }
  | { readonly kind: "replay"; readonly response: StoredResponse }
  | { readonly kind: "mismatch" };

export function decideIdempotency(
  stored: { readonly fingerprint: string; readonly response: StoredResponse } | undefined,
  fingerprint: string,
): IdempotencyDecision {
  if (stored === undefined) return { kind: "execute" };
  return stored.fingerprint === fingerprint
    ? { kind: "replay", response: stored.response }
    : { kind: "mismatch" };
}

/** JSON with object keys sorted at every level and undefined members dropped; array order is kept. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, member]) => member !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, member]) => [key, sortKeys(member)]),
    );
  }
  return value;
}

/**
 * What makes two requests "the same": method, route template, the resource and the validated body. The
 * route and resource are included so a key reused on another operation gets a 422, not a stored response.
 */
export function requestFingerprint(request: {
  readonly method: string;
  readonly route: string;
  readonly resourceId: string;
  readonly body: unknown;
}): string {
  return createHash("sha256")
    .update(canonicalJson([request.method, request.route, request.resourceId, request.body]))
    .digest("hex");
}

/** The header value: a UUID, optionally as a quoted structured-field string; normalised to lowercase. */
export function parseIdempotencyKey(
  raw: string | undefined,
):
  | { readonly ok: true; readonly key: IdempotencyKey }
  | { readonly ok: false; readonly reason: "missing" | "invalid" } {
  const trimmed = raw?.trim() ?? "";
  if (trimmed === "") return { ok: false, reason: "missing" };
  const unquoted =
    trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')
      ? trimmed.slice(1, -1)
      : trimmed;
  const parsed = IdempotencyKeySchema.safeParse(unquoted.toLowerCase());
  return parsed.success ? { ok: true, key: parsed.data } : { ok: false, reason: "invalid" };
}
