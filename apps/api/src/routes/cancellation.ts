import { AcceptOfferRequest, ConfirmCancellationRequest } from "@zenith/shared";
import { Router, type Request, type Response } from "express";
import type { AppDeps } from "../app";
import { requireSubscriber } from "../auth/guards";
import { parseIdempotencyKey, type IdempotencyKey } from "../domain/cancellation/idempotency";
import { cancellationProblems } from "../http/cancellation-problems";
import { problems } from "../http/errors";
import { createCancellationService } from "../services/cancellation";
import type { CommandResult } from "../services/idempotent";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A malformed id is a 404 like an unknown or foreign one: nothing about existence leaks. */
function pathId(raw: string): string {
  if (!UUID.test(raw)) throw problems.notFound();
  return raw.toLowerCase();
}

function idempotencyKey(raw: string | undefined): IdempotencyKey {
  const parsed = parseIdempotencyKey(raw);
  if (parsed.ok) return parsed.key;
  throw parsed.reason === "missing"
    ? cancellationProblems.idempotencyKeyRequired()
    : cancellationProblems.idempotencyKeyInvalid();
}

/**
 * express.json() parses only application/json and leaves any other body unread: without this check a
 * confirm sent as text/plain would cancel and silently drop its reason. A request without a Content-Type
 * has no body to lose (an empty confirm is valid), so only a declared non-JSON type is refused.
 */
function requireJsonBody(req: Request): void {
  if (req.headers["content-type"] !== undefined && req.is("application/json") === false) {
    throw problems.unsupportedMediaType();
  }
}

function send(res: Response, result: CommandResult): void {
  if (result.replayed) res.set("Idempotent-Replayed", "true");
  res.status(result.status).json(result.body);
}

/**
 * The subscriber's cancellation-save flow. Every route requires a subscriber token: the merchant and the
 * subscriber come only from it, ids in the path are lookups inside that scope.
 */
export function cancellationRouter({ db }: Pick<AppDeps, "db">): Router {
  const service = createCancellationService(db);
  const router = Router();

  router.get("/subscriptions/current", async (req, res) => {
    res.json(await service.currentSubscription(requireSubscriber(req)));
  });

  router.post("/subscriptions/:subscription_id/cancellations", async (req, res) => {
    const principal = requireSubscriber(req);
    const result = await service.start(principal, pathId(req.params.subscription_id));
    if (result.created) res.status(201).location(`/v1/cancellations/${result.body.attempt.id}`);
    res.json(result.body);
  });

  router.get("/cancellations/:attempt_id", async (req, res) => {
    res.json(await service.getAttempt(requireSubscriber(req), pathId(req.params.attempt_id)));
  });

  router.get("/cancellations/:attempt_id/offers", async (req, res) => {
    res.json(await service.getOffers(requireSubscriber(req), pathId(req.params.attempt_id)));
  });

  // accept and confirm need an Idempotency-Key: a retry with the same key replays the first response.
  router.post("/cancellations/:attempt_id/accept", async (req, res) => {
    const principal = requireSubscriber(req);
    const attemptId = pathId(req.params.attempt_id);
    requireJsonBody(req);
    const body = AcceptOfferRequest.parse(req.body);
    const key = idempotencyKey(req.get("Idempotency-Key"));
    send(
      res,
      await service.accept(principal, attemptId, { offer_id: body.offer_id.toLowerCase() }, key),
    );
  });

  router.post("/cancellations/:attempt_id/confirm", async (req, res) => {
    const principal = requireSubscriber(req);
    const attemptId = pathId(req.params.attempt_id);
    // No body at all is a valid confirm: express.json() leaves req.body undefined then.
    requireJsonBody(req);
    const body = ConfirmCancellationRequest.parse(req.body ?? {});
    const key = idempotencyKey(req.get("Idempotency-Key"));
    send(res, await service.confirm(principal, attemptId, body, key));
  });

  return router;
}
