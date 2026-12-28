import { messageOf, type Diagnostics } from "./diagnostics.js";
import type { ExceptionEvent, HttpEvent, MetriqueeUser } from "./events.js";
import { limitTags, limitUser } from "./scope.js";

interface EventView {
  readonly timestamp: string;
  readonly traceId: string;
  route: string | null;
  user: MetriqueeUser | null;
  tags: Record<string, string>;
}

/** A request, as `beforeSend` sees it: already masked. */
export interface RequestEventView extends EventView {
  readonly kind: "http";
  path: string;
  readonly method: string;
  readonly statusCode: number;
  readonly durationMs: number;
  headers: Record<string, string[]>;
  requestBody: string | null;
  responseBody: string | null;
}

/** An error, as `beforeSend` sees it. `path`, `route` and `method` are null outside a request. */
export interface ExceptionEventView extends EventView {
  readonly kind: "exception";
  path: string | null;
  readonly method: string | null;
  readonly exceptionType: string;
  exceptionMessage: string;
  stackTrace: string;
}

export type MetriqueeEvent = RequestEventView | ExceptionEventView;

/** Changes the event in place; `false` drops it. */
export type BeforeSend = (event: MetriqueeEvent) => boolean | void;

/** The event to send, or null when `callback` dropped it. When it fails, the event is sent as it was. */
export function filterHttp(
  event: HttpEvent,
  callback: BeforeSend | undefined,
  log: Diagnostics,
): HttpEvent | null {
  if (!callback) return event;
  const view: RequestEventView = {
    kind: "http",
    timestamp: event.timestamp,
    traceId: event.traceId,
    path: event.path,
    route: event.route,
    method: event.method,
    statusCode: event.statusCode,
    durationMs: event.durationMs,
    headers: Object.fromEntries(Object.entries(event.headers).map(([name, values]) => [name, [...values]])),
    requestBody: event.requestBody,
    responseBody: event.responseBody,
    user: event.user && { ...event.user },
    tags: { ...event.tags },
  };
  return run(callback, view, log, event, () => ({
    ...event,
    path: view.path ?? event.path,
    route: view.route ?? null,
    headers: view.headers ?? {},
    // A body the callback removed has no status either.
    requestBody: view.requestBody ?? null,
    responseBody: view.responseBody ?? null,
    requestBodyStatus: event.requestBody !== null && !view.requestBody ? null : event.requestBodyStatus,
    responseBodyStatus: event.responseBody !== null && !view.responseBody ? null : event.responseBodyStatus,
    user: limitUser(view.user),
    tags: limitTags(Object.entries(view.tags ?? {})),
  }));
}

export function filterException(
  event: ExceptionEvent,
  callback: BeforeSend | undefined,
  log: Diagnostics,
): ExceptionEvent | null {
  if (!callback) return event;
  const view: ExceptionEventView = {
    kind: "exception",
    timestamp: event.timestamp,
    traceId: event.traceId,
    path: event.path,
    route: event.route,
    method: event.method,
    exceptionType: event.type,
    exceptionMessage: event.message,
    stackTrace: event.stackTrace,
    user: event.user && { ...event.user },
    tags: { ...event.tags },
  };
  return run(callback, view, log, event, () => ({
    ...event,
    path: view.path ?? null,
    route: view.route ?? null,
    message: view.exceptionMessage ?? "",
    stackTrace: view.stackTrace ?? "",
    user: limitUser(view.user),
    tags: limitTags(Object.entries(view.tags ?? {})),
  }));
}

function run<E>(
  callback: BeforeSend,
  view: MetriqueeEvent,
  log: Diagnostics,
  original: E,
  changed: () => E,
): E | null {
  try {
    const result: unknown = callback(view);
    if (result === false) return null;
    if (result instanceof Promise) {
      // Not waited for, and its rejection must not reach the app.
      result.catch(() => {});
      throw new Error("it returned a promise, it must be synchronous");
    }
    return changed();
  } catch (error) {
    log.warn(
      `beforeSend failed for an event of kind ${view.kind}; it is sent unchanged: ${messageOf(error)}`,
    );
    return original;
  }
}
