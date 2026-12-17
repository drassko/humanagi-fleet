import { randomUUID } from "node:crypto";
import { pino, type DestinationStream, type Logger } from "pino";

/**
 * Structured JSON logging shared by every TypeScript service (CLAUDE.md §5.3).
 * Field names are the same in the Python workers: service, request_id,
 * correlation_id, tenant_id, robot_id; robot-link adds connection_id and
 * command_id (F-08).
 */
export interface LogContext {
  request_id?: string;
  correlation_id?: string;
  tenant_id?: string;
  robot_id?: string;
  connection_id?: string;
  command_id?: string;
}

/**
 * Secret key fragments (rule 15). A key is redacted when its lower-cased name
 * contains any of these, so `Authorization`, `access_token`, `client_secret` and
 * `x-api-key` are all covered. The Python workers use the same list and rule.
 */
export const SECRET_KEY_PARTS = [
  "authorization",
  "password",
  "secret",
  "token",
  "cookie",
  "api_key",
  "api-key",
  "apikey",
] as const;

export const REDACTED = "[redacted]";

export function isSecretKey(key: string): boolean {
  const k = key.toLowerCase();
  return SECRET_KEY_PARTS.some((part) => k.includes(part));
}

function isKeptAsIs(value: object): boolean {
  return value instanceof Date || value instanceof ArrayBuffer || ArrayBuffer.isView(value);
}

function redactEntries(
  value: object,
  seen: WeakSet<object>,
  skip: ReadonlySet<string> = new Set(),
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(value)
      .filter(([k]) => !skip.has(k))
      .map(([k, v]) => [k, isSecretKey(k) ? REDACTED : redact(v, seen)]),
  );
}

/**
 * Returns a copy with every secret key replaced, at any depth. Walks arrays,
 * plain objects, Error objects (type, message, stack, cause and their own
 * fields, such as an HTTP client's `config.headers`) and other class instances
 * (their own fields, or their `toJSON()` result). Dates and binary buffers are
 * kept as they are. `formatters.log` runs before pino's serializers, so errors
 * are flattened here rather than left to the `err` serializer.
 */
export function redact(value: unknown, seen: WeakSet<object> = new WeakSet()): unknown {
  if (value === null || typeof value !== "object" || isKeptAsIs(value)) return value;
  if (seen.has(value)) return "[circular]";
  seen.add(value);
  if (Array.isArray(value)) return value.map((v) => redact(v, seen));
  if (value instanceof Error) {
    const out: Record<string, unknown> = {
      type: value.name,
      message: value.message,
      stack: value.stack,
    };
    if (value.cause !== undefined) out.cause = redact(value.cause, seen);
    return { ...out, ...redactEntries(value, seen, new Set(Object.keys(out))) };
  }
  const toJSON: unknown = (value as { toJSON?: unknown }).toJSON;
  if (typeof toJSON === "function") return redact((toJSON as () => unknown).call(value), seen);
  return redactEntries(value, seen);
}

export function createLogger(service: string, destination?: DestinationStream): Logger {
  const options = {
    base: { service },
    messageKey: "message",
    // redact() already flattens Error objects; pino's default err serializer
    // would re-serialize that result and change its shape.
    serializers: { err: (value: unknown) => value },
    timestamp: pino.stdTimeFunctions.isoTime,
    formatters: {
      level: (label: string) => ({ level: label }),
      // The fields of each call are walked here; child bindings below.
      log: (object: Record<string, unknown>) => redact(object) as Record<string, unknown>,
    },
  };
  const logger = destination ? pino(options, destination) : pino(options);
  // pino's formatters do not see child() or setBindings() bindings. Child loggers inherit from
  // their parent object, so this wrapper also covers grandchildren.
  // eslint-disable-next-line @typescript-eslint/unbound-method -- called below with the right `this`
  const protoChild = logger.child;
  logger.child = function (this: Logger, bindings, childOptions) {
    return protoChild.call(this, redact(bindings) as typeof bindings, childOptions);
  } as typeof logger.child;
  // eslint-disable-next-line @typescript-eslint/unbound-method -- called below with the right `this`
  const protoSetBindings = logger.setBindings;
  logger.setBindings = function (this: Logger, bindings) {
    protoSetBindings.call(this, redact(bindings) as typeof bindings);
  };
  return logger;
}

/** An incoming request or correlation ID is kept only if it matches this: 1–64 of [A-Za-z0-9-]. */
export const CORRELATION_ID_PATTERN = /^[A-Za-z0-9-]{1,64}$/;

/**
 * Returns the incoming request or correlation ID when it is 1–64 characters of
 * `[A-Za-z0-9-]`, and a new UUID otherwise, so a client cannot inject log
 * content or oversized values through the header.
 */
export function correlationId(incoming?: string | null): string {
  return typeof incoming === "string" && CORRELATION_ID_PATTERN.test(incoming)
    ? incoming
    : randomUUID();
}

export type { Logger } from "pino";

/**
 * A child logger that carries the request context on every line. Accepts any
 * pino-compatible logger, including Fastify's request logger.
 */
export function withContext<L extends { child(bindings: LogContext): L }>(
  logger: L,
  context: LogContext,
): L {
  return logger.child(context);
}

/**
 * Replaces the values of the given keys (exact, case-sensitive names) at any
 * depth. Used for fields that are secret in one module but ordinary elsewhere:
 * the sign-in module's `code`, `state` and `nonce` (F-04, Technical Plan §12),
 * which the root list cannot hold without hiding every `err.code` and the audit
 * runner's chain `state`.
 */
export function redactExact(
  value: unknown,
  keys: ReadonlySet<string>,
  seen: WeakSet<object> = new WeakSet(),
): unknown {
  if (value === null || typeof value !== "object" || isKeptAsIs(value)) return value;
  if (seen.has(value)) return "[circular]";
  seen.add(value);
  if (Array.isArray(value)) return value.map((v) => redactExact(v, keys, seen));
  if (value instanceof Error) return value;
  return Object.fromEntries(
    Object.entries(value).map(([k, v]) => [k, keys.has(k) ? REDACTED : redactExact(v, keys, seen)]),
  );
}

type LogFn = (obj: object, msg?: string) => void;
export interface ExactRedactingLogger {
  debug: LogFn;
  info: LogFn;
  warn: LogFn;
  error: LogFn;
}

/**
 * A logger whose calls first redact the given exact keys, then go through the
 * wrapped logger (and so through the root list as well).
 */
export function withExactRedaction(
  logger: Pick<Logger, "debug" | "info" | "warn" | "error">,
  keys: readonly string[],
): ExactRedactingLogger {
  const set = new Set(keys);
  const wrap =
    (level: "debug" | "info" | "warn" | "error"): LogFn =>
    (obj, msg) => {
      logger[level](redactExact(obj, set) as object, msg);
    };
  return { debug: wrap("debug"), info: wrap("info"), warn: wrap("warn"), error: wrap("error") };
}
