import type { OrderStatus } from "@zenith/shared";
import type { MerchantPrincipal } from "../auth/principal";
import type { Tx } from "../db";
import type { KeysetPosition } from "../http/cursor";

export interface Order {
  id: string;
  totalCents: number;
  status: OrderStatus;
}

export interface ListOrdersFilter {
  status: OrderStatus | undefined;
  limit: number;
  after: KeysetPosition | undefined;
}

// One static statement: every value travels as a $n parameter, never as SQL text.
// Keyset pagination: "rows after the last one of the previous page" in the order of the indexes
// (merchant_id, status, created_at DESC, id DESC) and (merchant_id, created_at DESC, id DESC) from
// migrations 0003/0004, so every page is a short index scan (db/perf/). LIMIT $5 asks for one extra
// row to know if there is a next page.
const LIST_ORDERS = `
  SELECT id, total_cents, status,
         to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at_key
  FROM orders
  WHERE merchant_id = $1
    AND ($2::text IS NULL OR status = $2)
    AND ($3::timestamptz IS NULL OR (created_at, id) < ($3::timestamptz, $4::uuid))
  ORDER BY created_at DESC, id DESC
  LIMIT $5`;

interface OrderRow {
  id: string;
  total_cents: number; // bigint, parsed to a safe integer by the pool's int8 parser
  status: OrderStatus;
  created_at_key: string;
}

/**
 * The merchant's orders, newest first. The merchant is the transaction's principal, never an argument:
 * the explicit `merchant_id = $1` keeps the query on the tenant index, and RLS backs it up.
 */
export async function listOrders(
  tx: Tx<MerchantPrincipal>,
  filter: ListOrdersFilter,
): Promise<{ orders: Order[]; next: KeysetPosition | undefined }> {
  const rows = await tx.query<OrderRow>(LIST_ORDERS, [
    tx.principal.merchantId,
    filter.status ?? null,
    filter.after?.createdAt ?? null,
    filter.after?.id ?? null,
    filter.limit + 1,
  ]);
  const page = rows.slice(0, filter.limit);
  const last = page.at(-1);
  return {
    orders: page.map((row) => ({ id: row.id, totalCents: row.total_cents, status: row.status })),
    next:
      rows.length > filter.limit && last !== undefined
        ? { createdAt: last.created_at_key, id: last.id }
        : undefined,
  };
}
