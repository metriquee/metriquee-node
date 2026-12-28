import { Client } from "./client.js";
import { stderrDiagnostics } from "./diagnostics.js";
import type { MetriqueeUser } from "./events.js";
import { patchHttpServers } from "./http.js";
import { patchLoggers } from "./log-sources.js";
import { resolveOptions, type MetriqueeOptions } from "./options.js";
import { limitUser } from "./scope.js";
import { state } from "./state.js";

export type { BeforeSend, ExceptionEventView, MetriqueeEvent, RequestEventView } from "./before-send.js";
export type { MetriqueeUser } from "./events.js";
export type {
  BatchOptions,
  ExceptionOptions,
  HttpOptions,
  ListOption,
  LogOptions,
  MetriqueeOptions,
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

/** Sends what is waiting and stops the SDK. Only needed where the process does not end by itself. */
export async function close(): Promise<void> {
  const shared = state();
  const client = shared.client;
  shared.client = null;
  await client?.close();
}
