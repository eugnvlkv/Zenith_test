import type { SubscriberPrincipal } from "../auth/principal";
import type { Tx } from "../db";
import type { IdempotencyKey, StoredResponse } from "../domain/cancellation/idempotency";

type SubscriberTx = Tx<SubscriberPrincipal>;

// One subscriber's money commands run one at a time. A transaction-level advisory lock: released by
// COMMIT or ROLLBACK, and safe behind a transaction-mode pooler. A duplicate waits here, at most the pool's
// lock_timeout (2 s), and then reads the key the first request committed. The ids go through ::uuid, so
// the lock key does not depend on how a token spells them.
const LOCK_SUBSCRIBER_COMMANDS = `
  SELECT pg_advisory_xact_lock(
    hashtextextended('cancellation:' || $1::uuid::text || ':' || $2::uuid::text, 0))`;

const FIND_KEY = `
  SELECT request_fingerprint, response_status, response_body FROM idempotency_keys
  WHERE merchant_id = $1 AND subscriber_id = $2 AND key = $3`;

// Written once and complete, in the same transaction as the effect: COMMIT keeps both, ROLLBACK neither.
const INSERT_KEY = `
  INSERT INTO idempotency_keys
    (merchant_id, subscriber_id, key, request_fingerprint, response_status, response_body)
  VALUES ($1, $2, $3, $4, $5, $6::jsonb)
  RETURNING response_status, response_body`;

const scope = (tx: SubscriberTx): [string, string] => [
  tx.principal.merchantId,
  tx.principal.subscriberId,
];

export async function lockSubscriberCommands(tx: SubscriberTx): Promise<void> {
  await tx.query(LOCK_SUBSCRIBER_COMMANDS, scope(tx));
}

export async function findKey(
  tx: SubscriberTx,
  key: IdempotencyKey,
): Promise<{ fingerprint: string; response: StoredResponse } | undefined> {
  const [row] = await tx.query<{
    request_fingerprint: string;
    response_status: number;
    response_body: unknown;
  }>(FIND_KEY, [...scope(tx), key]);
  return row === undefined
    ? undefined
    : {
        fingerprint: row.request_fingerprint,
        response: { status: row.response_status, body: row.response_body },
      };
}

/** Returns the response as stored (jsonb), so the first answer and every replay are the same bytes. */
export async function insertKey(
  tx: SubscriberTx,
  key: IdempotencyKey,
  fingerprint: string,
  response: StoredResponse,
): Promise<StoredResponse> {
  const [row] = await tx.query<{ response_status: number; response_body: unknown }>(INSERT_KEY, [
    ...scope(tx),
    key,
    fingerprint,
    response.status,
    JSON.stringify(response.body),
  ]);
  if (row === undefined) throw new Error("insert into idempotency_keys returned no row");
  return { status: row.response_status, body: row.response_body };
}
