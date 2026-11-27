import * as z from "zod/mini";

/** RFC 9457 problem details, as emitted by the API with `Content-Type: application/problem+json`. */
export const ProblemDetails = z.looseObject({
  type: z._default(z.string(), "about:blank"),
  title: z.string(),
  status: z.int().check(z.gte(400), z.lte(599)),
  /** Stable machine-readable slug in kebab-case, e.g. "not-found", "request-in-progress". */
  code: z.optional(z.string()),
  detail: z.optional(z.string()),
  instance: z.optional(z.string()),
  request_id: z.optional(z.string()),
  errors: z.optional(
    z.array(z.object({ path: z.string(), message: z.string(), code: z.optional(z.string()) })),
  ),
});
export type ProblemDetails = z.infer<typeof ProblemDetails>;

export const PROBLEM_CONTENT_TYPE = "application/problem+json";
