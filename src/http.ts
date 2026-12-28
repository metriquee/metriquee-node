import { randomUUID } from "node:crypto";
import * as http from "node:http";
import * as https from "node:https";
import { trace } from "@opentelemetry/api";
import { BodyCollector, type CapturedBody } from "./body.js";
import type { Client } from "./client.js";
import { decompress } from "./decompress.js";
import { messageOf } from "./diagnostics.js";
import type { Settings } from "./options.js";
import { RequestScope } from "./scope.js";
import { state } from "./state.js";

/** The client went away before the app answered. Not a real status; nginx made it a convention. */
const CLIENT_CLOSED = 499;

type Emit = (this: http.Server, event: string | symbol, ...args: unknown[]) => boolean;

/**
 * Collects the requests of every HTTP and HTTPS server of the process, whatever the framework and whether
 * the server exists already. The patch is on the prototype, so it does not matter how `http` was imported.
 */
export function patchHttpServers(): void {
  const shared = state();
  if (shared.httpPatched) return;
  shared.httpPatched = true;
  for (const { prototype } of [http.Server, https.Server]) {
    const emit = prototype.emit as Emit;
    prototype.emit = function (this: http.Server, event: string | symbol, ...args: unknown[]) {
      const next = () => emit.call(this, event, ...args);
      // Read every time: the client can be closed and another one started.
      const client = state().client;
      if (event !== "request" || !client) return next();
      return handle(client, args[0] as http.IncomingMessage, args[1] as http.ServerResponse, next);
    } as typeof prototype.emit;
  }
}

/** Whether the app does not want this request, by `http.excludedPaths`. */
export function isExcludedPath(url: string | undefined, settings: Settings): boolean {
  const path = pathOf(url).toLowerCase();
  return settings.http.excludedPaths.some((prefix) => path.startsWith(prefix));
}

function handle(
  client: Client,
  request: http.IncomingMessage,
  response: http.ServerResponse,
  next: () => boolean,
): boolean {
  let scope: RequestScope;
  try {
    // A server that passes its requests on to another one: it is still one request.
    if (client.scope(request)?.request === request) return next();
    scope = new RequestScope(request, request.method ?? "GET", pathOf(request.url));
    scope.traceId = trace.getActiveSpan()?.spanContext().traceId ?? scope.traceId;
    client.enter(scope);
    runListenersIn(client, scope, request);
    runListenersIn(client, scope, response);
    response.once("close", () => client.sendUnhandled(scope, response));
    if (client.settings.http.enabled && !isExcludedPath(request.url, client.settings))
      watch(client, scope, response);
  } catch (error) {
    client.log.warn(`a request could not be collected: ${messageOf(error)}`);
    return next();
  }
  return client.run(scope, next);
}

// Node emits the events of a request from the connection, outside the context of the request: without this
// everything after a body parser would have lost it.
function runListenersIn(client: Client, scope: RequestScope, emitter: NodeJS.EventEmitter): void {
  const emit = emitter.emit;
  emitter.emit = function (this: NodeJS.EventEmitter, ...args: Parameters<typeof emit>) {
    return client.run(scope, () => emit.apply(this, args));
  };
}

function watch(client: Client, scope: RequestScope, response: http.ServerResponse): void {
  const { request } = scope;
  const { captureRequestBody, captureResponseBody } = client.settings.http;
  const started = performance.now();
  // Before the app runs, which may change them.
  const headers = client.bodyRules.masker.maskHeaders(request.headersDistinct as Record<string, string[]>);
  const requestType = request.headers["content-type"] ?? null;
  const requestLength = length(request.headers["content-length"]);

  let requestBytes = 0;
  let requestBody: BodyCollector | undefined;
  if (captureRequestBody)
    requestBody = new BodyCollector(
      requestType,
      requestLength,
      client.bodyRules,
      encoding(request.headers["content-encoding"]),
    );
  // The parser hands every chunk to `push`. Listening to `data` instead would start the stream before the
  // app is ready to read it.
  const push = request.push;
  request.push = function (this: http.IncomingMessage, chunk: unknown, ...rest: [BufferEncoding?]) {
    if (Buffer.isBuffer(chunk)) {
      requestBytes += chunk.length;
      requestBody?.add(chunk);
    }
    return push.call(this, chunk, ...rest);
  };

  // Headers given to writeHead are not always visible with getHeader.
  const written = new Map<string, string>();
  const header = (name: string): string | null => {
    const value = written.get(name) ?? response.getHeader(name);
    return value === undefined ? null : String(value);
  };
  const writeHead = response.writeHead as (...args: unknown[]) => http.ServerResponse;
  response.writeHead = function (this: http.ServerResponse, ...args: unknown[]) {
    for (const [name, value] of headerPairs(typeof args[1] === "string" ? args[2] : args[1]))
      written.set(String(name).toLowerCase(), String(value));
    return writeHead.apply(this, args);
  } as typeof response.writeHead;

  let responseBytes = 0;
  let responseBody: BodyCollector | undefined;
  const count = (chunk: unknown, chunkEncoding: unknown) => {
    if (typeof chunk !== "string" && !(chunk instanceof Uint8Array)) return;
    if (!hasBody(scope.method, response.statusCode)) return;
    if (!captureResponseBody) {
      responseBytes +=
        typeof chunk === "string" ? Buffer.byteLength(chunk, asEncoding(chunkEncoding)) : chunk.length;
      return;
    }
    const data =
      typeof chunk === "string"
        ? Buffer.from(chunk, asEncoding(chunkEncoding))
        : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    responseBytes += data.length;
    responseBody ??= new BodyCollector(
      header("content-type"),
      length(header("content-length")),
      client.bodyRules,
      encoding(header("content-encoding")),
    );
    responseBody.add(data);
  };
  for (const name of ["write", "end"] as const) {
    const original = response[name] as (...args: unknown[]) => unknown;
    response[name] = function (this: http.ServerResponse, ...args: unknown[]) {
      count(args[0], args[1]);
      return original.apply(this, args);
    } as never;
  }

  // Always emitted, also when the client goes away.
  response.once("close", () => {
    client.requestCount++;
    const statusCode = response.headersSent ? response.statusCode : CLIENT_CLOSED;
    const durationMs = Math.round((performance.now() - started) * 10) / 10;
    const { sampleRate } = client.settings.http;
    // Failures are always sent.
    const always = statusCode >= 500 || scope.exceptionSent;
    if (!always && sampleRate < 1 && Math.random() >= sampleRate) return;

    const timestamp = new Date().toISOString();
    const send = (sent: CapturedBody, received: CapturedBody) =>
      client.captureHttp({
        id: randomUUID(),
        timestamp,
        path: scope.path,
        route: scope.route,
        method: scope.method,
        statusCode,
        durationMs,
        headers,
        traceId: scope.traceId,
        requestSizeBytes: requestLength ?? (requestBytes || null),
        responseSizeBytes: responseBytes || length(header("content-length")),
        requestBody: sent.text,
        responseBody: received.text,
        requestBodyStatus: sent.status,
        responseBodyStatus: received.status,
        requestContentType: requestType,
        responseContentType: header("content-type"),
        user: scope.user,
        tags: scope.tagsWith(),
        sampleRate: always || sampleRate >= 1 ? null : sampleRate,
      });
    const none: CapturedBody = { text: null, status: null };
    if (!requestBody && !responseBody) return send(none, none);
    client.track(
      Promise.all([requestBody?.finish(decompress) ?? none, responseBody?.finish(decompress) ?? none]).then(
        ([sent, received]) => send(sent, received),
      ),
    );
  });
}

/** Without the query string, decoded. */
export function pathOf(url: string | undefined): string {
  let path = (url ?? "/").split(/[?#]/, 1)[0]!;
  // `GET http://host/path`, as sent to a proxy.
  if (/^https?:\/\//i.test(path)) path = path.replace(/^https?:\/\/[^/]*/i, "");
  try {
    path = decodeURI(path);
  } catch {
    // Not valid percent-encoding: as it came.
  }
  return path || "/";
}

function hasBody(method: string, status: number): boolean {
  return method !== "HEAD" && status !== 204 && status !== 304;
}

function length(value: string | null | undefined): number | null {
  return value && /^\d+$/.test(value) ? Number(value) : null;
}

function encoding(value: string | null | undefined): string | null {
  return !value || value.trim().toLowerCase() === "identity" ? null : value;
}

function asEncoding(value: unknown): BufferEncoding {
  return typeof value === "string" && Buffer.isEncoding(value) ? value : "utf8";
}

// writeHead takes an object, `[name, value, name, value]` or `[[name, value]]`.
function headerPairs(headers: unknown): (readonly [unknown, unknown])[] {
  if (Array.isArray(headers)) {
    if (Array.isArray(headers[0])) return headers as [unknown, unknown][];
    return headers.flatMap((name, i) => (i % 2 === 0 ? [[name, headers[i + 1]] as const] : []));
  }
  return typeof headers === "object" && headers !== null ? Object.entries(headers) : [];
}
