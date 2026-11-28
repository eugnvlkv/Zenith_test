// src/routes/orders.ts — Part 1, fixed. Each numbered change is explained in docs/part1-bugfixes.md.
import { ORDER_STATUSES, type OrdersPage } from "@zenith/shared";
import { Router } from "express";
import * as z from "zod";
import type { AppDeps } from "../app";
import { requireMerchant } from "../auth/guards";
import { decodeCursor, encodeCursor } from "../http/cursor";
import { listOrders } from "../repositories/orders";

// #6: the query string is validated before it can reach SQL. A repeated, empty or unknown status,
// a limit outside 1..100, a malformed cursor or any unknown parameter (merchant_id included) is a 400.
const ListOrdersQuery = z.strictObject({
  status: z.enum(ORDER_STATUSES).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z
    .string()
    .max(512)
    .regex(/^[A-Za-z0-9_-]+$/)
    .optional(),
});

export function ordersRouter({ db }: Pick<AppDeps, "db">): Router {
  const router = Router();

  // GET /v1/orders?status=paid&limit=50&cursor=… — list the CURRENT merchant's orders, newest first
  router.get("/orders", async (req, res) => {
    // #2, #5: the tenant comes only from the verified token, and only a merchant may list orders.
    const principal = requireMerchant(req);
    const query = ListOrdersQuery.parse(req.query);
    const after = query.cursor === undefined ? undefined : decodeCursor(query.cursor);

    // #1, #4: awaited, so a database error reaches the problem+json handler instead of crashing the
    // process. #2: the transaction is scoped to this merchant and checked by row-level security.
    // #3: parameterized SQL only. #7: ordered, bounded and paginated.
    const page = await db.withTenant(
      principal,
      (tx) => listOrders(tx, { status: query.status, limit: query.limit, after }),
      { readOnly: true },
    );

    // #1, #8, #9: a plain DTO with numeric money, never the raw pg result.
    const body: OrdersPage = {
      orders: page.orders.map((o) => ({ id: o.id, total_cents: o.totalCents, status: o.status })),
      next_cursor: page.next === undefined ? null : encodeCursor(page.next),
    };
    res.json(body);
  });

  return router;
}
