/**
 * The `anon` PostgREST role's statement_timeout (#1642).
 *
 * Verified in production against `pg_roles.rolconfig`: anon is 3s,
 * authenticated is 8s — they are NOT the same, and every anonymous reader
 * used to assume 8s. Owner decision A4 (2026-09-16): anon STAYS at 3s (it
 * is the only real per-request bound on the public PostgREST surface — the
 * edge rate limiter in api/_lib/rateLimit.ts is per-instance in memory).
 *
 * This is the single source of truth for that number. Every anonymous
 * PostgREST reader — src-side (via `@/lib/postgrestTimeoutBudget`) and
 * api-side edge handlers (via a relative import, matching how api/_lib
 * already imports shared code from src/, e.g. api/_lib/solarHandler.ts) —
 * must reference it instead of a bare literal, so a future change to the
 * role's timeout cannot silently drift out of sync with the code that
 * assumes it.
 */
export const ANON_STATEMENT_TIMEOUT_MS = 3_000;

/** The `authenticated` role's statement_timeout (#1642), from the same probe. */
export const AUTHENTICATED_STATEMENT_TIMEOUT_MS = 8_000;

/**
 * The `service_role` statement_timeout set by migration `20260916153000`
 * (#1642). The collector keeps its own copy in `collector/src/config.ts`.
 */
export const SERVICE_ROLE_STATEMENT_TIMEOUT_MS = 30_000;

/**
 * How long PostgREST may queue a request for a pool connection before the
 * statement timer starts (#1642). The collector keeps its own copy.
 */
export const POSTGREST_POOL_ACQUISITION_TIMEOUT_MS = 10_000;

/**
 * How far past the server's own cancellation the client gives up, so a real
 * `57014` reaches the caller as an upstream error instead of racing a
 * client abort.
 */
export const CLIENT_TIMEOUT_MARGIN_MS = 2_000;

export type PostgrestRole = "anon" | "authenticated" | "service_role";

const STATEMENT_TIMEOUT_BY_ROLE: Readonly<Record<PostgrestRole, number>> = {
  anon: ANON_STATEMENT_TIMEOUT_MS,
  authenticated: AUTHENTICATED_STATEMENT_TIMEOUT_MS,
  service_role: SERVICE_ROLE_STATEMENT_TIMEOUT_MS,
};

/**
 * The client budget for one PostgREST request (#1675).
 *
 * - A read (GET or HEAD) gets the role's statement_timeout plus the margin.
 *   It leaves out the pool wait on purpose: aborting a read has no side
 *   effect, and a user-facing read should not wait an extra 10 s (see the
 *   runbook's anon section).
 * - Anything else (an insert, update, upsert, delete, or an RPC sent as
 *   POST) also gets the pool wait. Otherwise the client could give up on a
 *   write that was still queued and that the server then commits with no
 *   caller left to see the outcome.
 *
 * anon: 5 s read, 15 s write. authenticated: 10 s read, 20 s write.
 * service_role: 32 s read, 42 s write.
 */
export function postgrestClientTimeoutMs(
  role: PostgrestRole,
  method: string,
): number {
  return (
    STATEMENT_TIMEOUT_BY_ROLE[role] +
    (postgrestRequestKind(method) === "read"
      ? 0
      : POSTGREST_POOL_ACQUISITION_TIMEOUT_MS) +
    CLIENT_TIMEOUT_MARGIN_MS
  );
}

export type PostgrestRequestKind = "read" | "write";

/** GET and HEAD are reads; every other method (including a POST RPC) is a write. */
export function postgrestRequestKind(method: string): PostgrestRequestKind {
  const verb = method.toUpperCase();
  return verb === "GET" || verb === "HEAD" ? "read" : "write";
}

/**
 * Every client-budget timeout message starts with this (#1675). postgrest-js
 * does not throw a fetch failure: it returns `{ error: { message } }` with the
 * message `"<name>: <message>"`, and custom error fields are dropped. The
 * name plus this prefix is the one marker that survives that wrapping.
 */
export const POSTGREST_TIMEOUT_MESSAGE_PREFIX = "PostgREST timeout:";

const WRAPPED_TIMEOUT_MARKER = `TimeoutError: ${POSTGREST_TIMEOUT_MESSAGE_PREFIX}`;

const RESOURCE_MAX_LENGTH = 64;

/**
 * The PostgREST resource for a log line: the path after `/rest/v1/`, such as
 * a table name or `rpc/<fn>`. It keeps only `[A-Za-z0-9_./-]` and at most 64
 * characters. The caller passes a path, never a query string: filter values
 * can hold callsigns, user ids or emails.
 */
export function sanitizePostgrestResource(path: string): string {
  const cleaned = path
    .replace(/[^A-Za-z0-9_./-]/g, "")
    .slice(0, RESOURCE_MAX_LENGTH);
  return cleaned === "" ? "root" : cleaned;
}

export interface PostgrestTimeoutDetails {
  /** Already sanitised with sanitizePostgrestResource. */
  resource: string;
  /** Upper-case HTTP method. */
  method: string;
  role: PostgrestRole;
  kind: PostgrestRequestKind;
  budgetMs: number;
  elapsedMs: number;
}

/**
 * `PostgREST timeout: GET spot_history_live (anon read) after 5000 ms, budget 5000 ms`.
 * No headers, keys, tokens, full URL or query string.
 */
export function formatPostgrestTimeoutMessage(
  details: PostgrestTimeoutDetails,
): string {
  return (
    `${POSTGREST_TIMEOUT_MESSAGE_PREFIX} ${details.method} ${details.resource} ` +
    `(${details.role} ${details.kind}) after ${details.elapsedMs} ms, ` +
    `budget ${details.budgetMs} ms`
  );
}

/**
 * The abort reason when a PostgREST request runs out of its client budget
 * (#1675). Its name stays `TimeoutError`, so `classifyError` and the
 * postgrest-js wrapper both read it as a timeout. The fields are for callers
 * that see the raw error (a direct fetch, or `throwOnError()`); readers going
 * through postgrest-js only get the message.
 */
export class PostgrestClientTimeoutError extends Error {
  override readonly name = "TimeoutError";
  readonly resource: string;
  readonly method: string;
  readonly role: PostgrestRole;
  readonly kind: PostgrestRequestKind;
  readonly budgetMs: number;
  readonly elapsedMs: number;

  constructor(details: PostgrestTimeoutDetails) {
    super(formatPostgrestTimeoutMessage(details));
    this.resource = details.resource;
    this.method = details.method;
    this.role = details.role;
    this.kind = details.kind;
    this.budgetMs = details.budgetMs;
    this.elapsedMs = details.elapsedMs;
  }
}

/**
 * Whether `error` is a PostgREST client-budget timeout, in any of the shapes
 * a reader can hold (#1675):
 * - the raw error: name `TimeoutError`, message starting with the prefix;
 * - the postgrest-js result error (a plain object), or an Error a reader
 *   built from its message: the text contains `TimeoutError: PostgREST timeout:`.
 * A server-side statement timeout (57014) is a different error: the server
 * answered, and it does not match.
 */
export function isPostgrestClientTimeout(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const { name, message } = error as { name?: unknown; message?: unknown };
  if (typeof message !== "string") return false;
  if (
    name === "TimeoutError" &&
    message.startsWith(POSTGREST_TIMEOUT_MESSAGE_PREFIX)
  ) {
    return true;
  }
  return message.includes(WRAPPED_TIMEOUT_MARKER);
}

export interface PostgrestTimeoutFetchOptions {
  /** The Supabase project URL the client was built with. */
  supabaseUrl: string;
  /**
   * The role the request runs as: fixed for a single-role client, or read
   * from the outgoing headers for a client whose role follows the session.
   */
  role: PostgrestRole | ((headers: Headers) => PostgrestRole);
  /** The fetch to wrap. Defaults to the global fetch, looked up per call. */
  fetch?: typeof fetch;
}

/**
 * The first argument of fetch. Spelled from `fetch` itself because
 * `RequestInfo` is a DOM lib name that the Node api project lacks (#1698).
 */
type FetchInput = Parameters<typeof fetch>[0];

/** The URL string a fetch input names, whatever form it takes. */
function inputUrl(input: FetchInput): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

/** `new URL(raw).href`, or the raw text when it does not parse. */
function normalizedHref(raw: string): string {
  try {
    return new URL(raw).href;
  } catch {
    return raw;
  }
}

/**
 * The normalised URL a fetch input names, for comparing against a prefix
 * built from the project URL (see `supabaseApiPrefix`).
 */
export function fetchInputHref(input: FetchInput): string {
  return normalizedHref(inputUrl(input));
}

/**
 * `<supabaseUrl>/<path>` in normalised form. The project URL is trimmed and
 * parsed the way supabase-js parses it, so whitespace in an environment
 * variable, a default port or an upper-case host cannot change the match.
 */
export function supabaseApiPrefix(supabaseUrl: string, path: string): string {
  const trimmed = supabaseUrl.trim();
  const base = new URL(trimmed.endsWith("/") ? trimmed : `${trimmed}/`);
  return new URL(path, base).href;
}

/**
 * A `fetch` for supabase-js `global.fetch` that gives every PostgREST request
 * its client budget (#1675).
 *
 * Only URLs under `<supabaseUrl>/rest/v1/` get a budget. Auth (token
 * refresh), Storage (uploads) and Edge Function calls go through the same
 * `global.fetch` and pass through untouched, because the statement budget
 * says nothing about how long they may take. The project URL is trimmed and
 * parsed the way supabase-js parses it, and each request URL is compared in
 * its normalised form, so whitespace in an environment variable, a default
 * port or an upper-case host cannot switch the budget off.
 *
 * The budget is composed with any signal the caller passed (for example a
 * React Query cancellation through `.abortSignal()`): a caller abort still
 * aborts with the caller's own reason. This composes by hand instead of
 * with `AbortSignal.any`, which the app's ES2020 target does not guarantee
 * (Safari before 17.4 lacks it). A timer, unlike `AbortSignal.timeout`, can
 * also be driven by fake timers in tests.
 *
 * The budget covers the whole request, body included: the wrapper reads the
 * body into memory before it returns (PostgREST bodies are small; pages are
 * capped at 1000 rows, and postgrest-js reads the whole body anyway), then
 * disarms the timer and detaches from the caller signal, and hands back an
 * equivalent Response with the same status, status text, headers and body.
 * A request that finished, or whose fetch failed, never logs or aborts
 * later. When the budget runs out first, the request aborts with a
 * PostgrestClientTimeoutError and one `console.warn("[postgrest-timeout]")`
 * logs the same fields.
 */
export function createPostgrestTimeoutFetch(
  options: PostgrestTimeoutFetchOptions,
): typeof fetch {
  const restPrefix = supabaseApiPrefix(options.supabaseUrl, "rest/v1/");
  const restPath = new URL(restPrefix).pathname;

  return async (input, init) => {
    const baseFetch = options.fetch ?? fetch;
    const request =
      typeof input === "string" || input instanceof URL ? null : input;
    const href = fetchInputHref(input);
    if (!href.startsWith(restPrefix)) {
      return baseFetch(input, init);
    }

    const role =
      typeof options.role === "function"
        ? options.role(new Headers(init?.headers ?? request?.headers))
        : options.role;
    const method = (init?.method ?? request?.method ?? "GET").toUpperCase();
    const budget = withTimeout(init?.signal ?? request?.signal, {
      resource: sanitizePostgrestResource(
        new URL(href).pathname.slice(restPath.length),
      ),
      method,
      role,
      kind: postgrestRequestKind(method),
      budgetMs: postgrestClientTimeoutMs(role, method),
    });
    try {
      const response = await baseFetch(input, {
        ...init,
        signal: budget.signal,
      });
      return await buffered(response);
    } finally {
      budget.clear();
    }
  };
}

/** Statuses whose Response must be built with a null body. */
const NULL_BODY_STATUSES = new Set([101, 103, 204, 205, 304]);

/**
 * `response` with its body read to the end, so a deadline can cover the body
 * and then be cleared. Hands back an equivalent Response: same status,
 * status text, headers and body.
 */
export async function buffered(response: Response): Promise<Response> {
  const body =
    response.body === null || NULL_BODY_STATUSES.has(response.status)
      ? null
      : await response.arrayBuffer();
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

export interface RequestBudget {
  signal: AbortSignal;
  /** Disarms the timer and detaches from the caller signal. Idempotent. */
  clear: () => void;
}

function withTimeout(
  callerSignal: AbortSignal | null | undefined,
  request: Omit<PostgrestTimeoutDetails, "elapsedMs">,
): RequestBudget {
  return deadlineSignal(callerSignal, request.budgetMs, (elapsedMs) => {
    const details = { ...request, elapsedMs };
    console.warn("[postgrest-timeout]", details);
    return new PostgrestClientTimeoutError(details);
  });
}

/**
 * A signal for one request that aborts with `timeoutReason(elapsedMs)` once
 * `budgetMs` passes, or with the caller's own reason if `callerSignal`
 * aborts first. Composed by hand rather than with `AbortSignal.any` (Safari
 * before 17.4 lacks it), and timed with `setTimeout` so fake timers drive it.
 * Call `clear` once the request settles, so nothing aborts or logs later.
 */
export function deadlineSignal(
  callerSignal: AbortSignal | null | undefined,
  budgetMs: number,
  timeoutReason: (elapsedMs: number) => unknown,
): RequestBudget {
  const controller = new AbortController();
  if (callerSignal?.aborted) {
    controller.abort(callerSignal.reason);
    return { signal: controller.signal, clear: () => {} };
  }

  const startedAt = Date.now();
  const detach = () =>
    callerSignal?.removeEventListener("abort", onCallerAbort);
  const onCallerAbort = () => {
    clearTimeout(timer);
    controller.abort(callerSignal?.reason);
  };
  const timer = setTimeout(() => {
    detach();
    controller.abort(timeoutReason(Date.now() - startedAt));
  }, budgetMs);
  callerSignal?.addEventListener("abort", onCallerAbort, { once: true });
  return {
    signal: controller.signal,
    clear: () => {
      clearTimeout(timer);
      detach();
    },
  };
}
