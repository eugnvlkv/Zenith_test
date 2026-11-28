// src/routes/orders.ts — Part 1, fixed. Each numbered change is explained in docs/part1-bugfixes.md.
import { ORDER_STATUSES, type OrdersPage } from "@zenith/shared";
import { Router } from "express";
import * as z from "zod";
import { requireMerchant } from "../auth/guards";
import { pool } from "../db";
import { decodeCursor, encodeCursor } from "../http/cursor";
import { listOrders } from "../repositories/orders";

const router = Router();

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

// GET /v1/orders?status=paid&limit=50&cursor=… — list the CURRENT merchant's orders, newest first
router.get("/orders", async (req, res) => {
  // #2, #5: the tenant comes only from the verified token, and only a merchant may list orders.
  const { merchantId } = requireMerchant(req);
  const query = ListOrdersQuery.parse(req.query);

  // #1, #4: awaited, so a database error reaches the problem+json handler instead of crashing the
  // process. #3: parameterized SQL only. #7: ordered, bounded and paginated.
  const page = await listOrders(pool, merchantId, {
    status: query.status,
    limit: query.limit,
    after: query.cursor === undefined ? undefined : decodeCursor(query.cursor),
  });

  // #1, #8, #9: a plain DTO with numeric money, never the raw pg result.
  const body: OrdersPage = {
    orders: page.orders.map((o) => ({ id: o.id, total_cents: o.totalCents, status: o.status })),
    next_cursor: page.next === undefined ? null : encodeCursor(page.next),
  };
  res.json(body);
});

export default router;
