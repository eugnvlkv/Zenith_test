import * as z from "zod/mini";

/** Mirrors orders_status_check in db/migrations/0001_baseline.sql: change both together. */
export const ORDER_STATUSES = ["pending", "paid", "failed", "refunded"] as const;
export const OrderStatus = z.enum(ORDER_STATUSES);
export type OrderStatus = z.infer<typeof OrderStatus>;

/** One order as returned by GET /v1/orders. Money is integer cents. */
export const OrderDto = z.strictObject({
  id: z.string(),
  total_cents: z.number(),
  status: OrderStatus,
});
export type OrderDto = z.infer<typeof OrderDto>;

/** A page of orders, newest first. `next_cursor` is null on the last page. */
export const OrdersPage = z.strictObject({
  orders: z.array(OrderDto),
  next_cursor: z.nullable(z.string()),
});
export type OrdersPage = z.infer<typeof OrdersPage>;
