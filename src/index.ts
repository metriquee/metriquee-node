import { Client } from "./client.js";
import { stderrDiagnostics, type Diagnostics } from "./diagnostics.js";
import type { MetriqueeUser } from "./events.js";
import type { HealthCheck } from "./health.js";
import { patchHttpServers } from "./http.js";
import { patchLoggers } from "./log-sources.js";
import { DAY_SECONDS, resolveOptions, type MetriqueeOptions } from "./options.js";
import { limitUser } from "./scope.js";
import { state } from "./state.js";

export type { BeforeSend, ExceptionEventView, MetriqueeEvent, RequestEventView } from "./before-send.js";
export type { HealthStatus, MetriqueeUser } from "./events.js";
export type { HealthCheck, HealthCheckResult } from "./health.js";
export type {
  BatchOptions,
  ExceptionOptions,
  HealthOptions,
  HttpOptions,
  ListOption,
  LogOptions,
  MetricsOptions,
  MetriqueeOptions,
  TracingOptions,
} from "./options.js";

/**
 * Starts the SDK. Call it once, before the app is loaded: `node --import ./instrument.js app.js`.
 *
 * Without a connection string nothing is collected and nothing is sent. A malformed one throws.
 */
export function init(options: MetriqueeOptions = {}): void {
  const log = stderrDiagnostics(options.debug ?? false);
  const shared = state();
  if (shared.client) {
    log.warn("init was called again; the first call stays in effect");
    return;
  }
  const settings = resolveOptions(options, log);
  if (!settings.connection) {
    log.info("no connection string; nothing is collected");
    return;
  }
  warnWhenLate(log);
  const client = new Client(settings, settings.connection, log);
  shared.client = client;
  patchHttpServers();
  if (settings.logs.enabled) patchLoggers();
  client.start();
}

/**
 * Sends an error the app handled itself. Errors that reach the framework are sent without it, and the same
 * error is never sent twice. `tags` are added to the ones of the request, for this error only.
 */
export function captureException(
  error: unknown,
  tags?: Record<string, string | number | boolean | null>,
): void {
  state().client?.captureException(error, true, tags);
}

/** Sets the user of the current request, for its events. Outside a request it does nothing. */
export function setUser(
  user: { id?: string | number | null; email?: string | null; name?: string | null } | null,
): void {
  const scope = state().client?.scope();
  if (scope) scope.user = limitUser(user as MetriqueeUser | null);
}

/** Adds a tag to the events of the current request; null removes it. Outside a request it does nothing. */
export function setTag(key: string, value: string | number | boolean | null): void {
  state()
    .client?.scope()
    ?.setTag(key, value === null || value === undefined ? null : String(value));
}

/**
 * Adds a health check. It runs at once and then every `intervalSeconds` (default 60, whole seconds), and the
 * dashboard shows it under `name`. A check with the same name is replaced.
 */
export function addHealthCheck(
  name: string,
  check: HealthCheck,
  options: { intervalSeconds?: number } = {},
): void {
  const { intervalSeconds = 60 } = options;
  if (typeof name !== "string" || !name.trim()) throw new TypeError("a health check needs a name");
  if (typeof check !== "function") throw new TypeError(`health check "${name}" is not a function`);
  if (!(intervalSeconds > 0))
    throw new RangeError(`the interval of health check "${name}" must be greater than zero`);
  const shared = state();
  shared.healthChecks.set(name, {
    run: check,
    intervalSeconds: Math.min(Math.ceil(intervalSeconds), DAY_SECONDS),
  });
  shared.client?.watchHealth(name);
}

/** Sends what is waiting and stops the SDK. Only needed where the process does not end by itself. */
export async function close(): Promise<void> {
  const shared = state();
  const client = shared.client;
  shared.client = null;
  shared.healthChecks.clear();
  await client?.close();
}

// Next.js listens first and then calls `register`, and holds the requests until it has run.
function warnWhenLate(log: Diagnostics): void {
  if (process.env.NEXT_RUNTIME || !process.getActiveResourcesInfo().includes("TCPServerWrap")) return;
  log.warn(
    "init was called after the app had started to listen: requests and traces before it are missing. " +
      "Load it first: node --import ./instrument.js app.js",
  );
}
