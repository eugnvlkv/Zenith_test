export interface ProblemInit {
  status: number;
  /** Stable machine-readable slug in kebab-case, e.g. "not-found". Clients switch on it, never on text. */
  code: string;
  title: string;
  detail?: string;
  headers?: Readonly<Record<string, string>>;
  /** Extra members of the problem body, e.g. `errors` for validation failures. */
  extensions?: Readonly<Record<string, unknown>>;
  cause?: unknown;
}

/** An error that maps 1:1 to an RFC 9457 problem response. Throw it from anywhere in a request. */
export class AppError extends Error {
  override name = "AppError";
  readonly status: number;
  readonly code: string;
  readonly title: string;
  readonly detail: string | undefined;
  readonly headers: Readonly<Record<string, string>>;
  readonly extensions: Readonly<Record<string, unknown>>;

  constructor(init: ProblemInit) {
    super(init.detail ?? init.title, { cause: init.cause });
    this.status = init.status;
    this.code = init.code;
    this.title = init.title;
    this.detail = init.detail;
    this.headers = init.headers ?? {};
    this.extensions = init.extensions ?? {};
  }
}

const withDetail = (detail: string | undefined) => (detail === undefined ? {} : { detail });

export const problems = {
  badRequest: (code: string, detail?: string) =>
    new AppError({ status: 400, code, title: "Bad Request", ...withDetail(detail) }),
  unauthenticated: (reason: "missing" | "invalid") =>
    new AppError({
      status: 401,
      code: "unauthenticated",
      title: "Unauthorized",
      // RFC 6750: a request that sent no credentials gets no `error` attribute.
      headers: {
        "WWW-Authenticate":
          reason === "missing"
            ? 'Bearer realm="zenith-api"'
            : 'Bearer realm="zenith-api", error="invalid_token"',
      },
    }),
  forbidden: () => new AppError({ status: 403, code: "forbidden", title: "Forbidden" }),
  notFound: () => new AppError({ status: 404, code: "not-found", title: "Not Found" }),
  conflict: (code: string, detail?: string) =>
    new AppError({ status: 409, code, title: "Conflict", ...withDetail(detail) }),
  unprocessable: (code: string, detail?: string) =>
    new AppError({ status: 422, code, title: "Unprocessable Content", ...withDetail(detail) }),
  unsupportedMediaType: () =>
    new AppError({
      status: 415,
      code: "unsupported-media-type",
      title: "Unsupported Media Type",
      detail: "Send the request body as application/json.",
    }),
  serviceUnavailable: (cause?: unknown) =>
    new AppError({
      status: 503,
      code: "service-unavailable",
      title: "Service Unavailable",
      headers: { "Retry-After": "1" },
      cause,
    }),
} as const;
