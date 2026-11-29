import {
  decideIdempotency,
  type IdempotencyKey,
  type StoredResponse,
} from "../domain/cancellation/idempotency";
import { cancellationProblems } from "../http/cancellation-problems";

export interface CommandResult extends StoredResponse {
  /** true when the response was stored by an earlier request with the same Idempotency-Key. */
  readonly replayed: boolean;
}

/** Where keys live. In the API: the idempotency_keys table, inside the transaction of the effect. */
export interface KeyStore {
  /** Serialises the commands of one subscriber until the transaction ends. */
  lock(): Promise<void>;
  find(key: IdempotencyKey): Promise<{ fingerprint: string; response: StoredResponse } | undefined>;
  /** Stores the key with the response and returns the response as stored. */
  insert(
    key: IdempotencyKey,
    fingerprint: string,
    response: StoredResponse,
  ): Promise<StoredResponse>;
}

/**
 * The idempotency protocol. Lock the subscriber's commands, then look up the key: the same request
 * replays the stored response without running anything, another request with the key is a 422, a new key
 * runs the command and stores its 2xx response with the key. Anything thrown stores nothing (the caller's
 * transaction rolls back the effect and the key together), so a retry runs again.
 */
export async function runIdempotent(
  store: KeyStore,
  request: { readonly key: IdempotencyKey; readonly fingerprint: string },
  execute: () => Promise<StoredResponse>,
): Promise<CommandResult> {
  await store.lock();
  // READ COMMITTED: the lookup's snapshot is taken after the lock, so a duplicate that waited for the
  // first request sees the key it committed.
  const decision = decideIdempotency(await store.find(request.key), request.fingerprint);
  if (decision.kind === "replay") return { ...decision.response, replayed: true };
  if (decision.kind === "mismatch") throw cancellationProblems.idempotencyKeyReused();
  const response = await execute();
  return { ...(await store.insert(request.key, request.fingerprint, response)), replayed: false };
}
