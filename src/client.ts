import { AsyncLocalStorage } from "node:async_hooks";
import type { IncomingMessage, ServerResponse } from "node:http";
import { trace } from "@opentelemetry/api";
import { filterException, filterHttp } from "./before-send.js";
import type { BodyRules } from "./body.js";
import type { Connection } from "./connection.js";
import { messageOf, type Diagnostics } from "./diagnostics.js";
import type { HttpEvent, LogLevel } from "./events.js";
import { describeError, errorType, isClientError } from "./exceptions.js";
import { sendBeforeExit } from "./exit.js";
import { buildLogEvent, type LogInput } from "./log-entry.js";
import { HealthPublisher } from "./health.js";
import { Masker } from "./masking.js";
import { MetricsCollector } from "./metrics.js";
import type { Settings } from "./options.js";
import { RemoteLogRules } from "./remote-log-rules.js";
import { limitTags, type RequestScope } from "./scope.js";
import { state } from "./state.js";
import { Sender } from "./sender.js";
import { Tracing, TRACES_PATH } from "./tracing.js";
import { BATCH_PATH, IngestClient } from "./transport.js";

const SIGNALS = ["SIGTERM", "SIGINT"] as const;

/** The running SDK. There is at most one in a process, see state.ts. */
export class Client {
  readonly bodyRules: BodyRules;
  /** Requests finished since the start. */
  requestCount = 0;

  private readonly current = new AsyncLocalStorage<RequestScope>();
  private readonly scopes = new WeakMap<IncomingMessage, RequestScope>();
  private readonly sentErrors = new WeakSet<object>();
  /** Events whose bodies are still being read. */
  private readonly pending = new Set<Promise<void>>();
  private readonly ingest: IngestClient;
  private readonly sender: Sender;
  private readonly logRules: RemoteLogRules;
  private readonly metrics: MetricsCollector;
  private readonly health: HealthPublisher;
  private readonly tracing: Tracing | undefined;

  constructor(
    readonly settings: Settings,
    private readonly connection: Connection,
    readonly log: Diagnostics,
  ) {
    const { batch, http, environment, release, host } = settings;
    this.bodyRules = {
      masker: new Masker(http.maskedFields, http.sensitiveHeaders),
      contentTypes: http.contentTypes,
      maxBodyBytes: http.maxBodyBytes,
    };
    this.ingest = new IngestClient(connection, batch.requestTimeoutSeconds * 1000, batch.compressPayload);
    this.sender = new Sender(
      {
        batchSize: batch.maxBatchSize,
        flushIntervalMs: batch.flushIntervalSeconds * 1000,
        maxQueueSize: batch.maxQueueSize,
        maxPayloadBytes: batch.maxPayloadSizeMb * 1024 * 1024,
        environment,
        release,
        host,
      },
      this.ingest.sendBatch,
      log,
    );
    this.logRules = new RemoteLogRules(this.ingest, log);
    this.metrics = new MetricsCollector(
      settings.metrics.intervalSeconds,
      () => this.requestCount,
      (event) => this.sender.enqueue("metricsEvents", event),
    );
    this.health = new HealthPublisher(
      settings.health.intervalSeconds,
      state().healthChecks,
      (event) => this.sender.enqueue("healthEvents", event),
      log,
    );
    if (settings.tracing.enabled)
      this.tracing = new Tracing(
        settings,
        connection,
        this.bodyRules.masker,
        (request) => this.scopes.get(request),
        log,
      );
  }

  start(): void {
    this.tracing?.start();
    this.sender.start();
    if (this.settings.logs.enabled) this.logRules.start();
    if (this.settings.metrics.enabled) this.metrics.start();
    if (this.settings.health.enabled) this.health.start();
    process.on("uncaughtExceptionMonitor", this.onUncaught);
    process.on("exit", this.sendNow);
    for (const signal of SIGNALS) process.on(signal, this.onSignal);
  }

  /** Sends what is waiting and stops. */
  async close(): Promise<void> {
    this.logRules.stop();
    this.metrics.stop();
    this.health.stop();
    process.off("uncaughtExceptionMonitor", this.onUncaught);
    for (const signal of SIGNALS) process.off(signal, this.onSignal);
    await Promise.all(this.pending);
    await Promise.all([this.sender.stop(), this.tracing?.stop()]);
    process.off("exit", this.sendNow);
    this.ingest.close();
  }

  /** The scope of `request`, or of the request this code runs in. */
  scope(request?: IncomingMessage): RequestScope | undefined {
    return (request && this.scopes.get(request)) ?? this.current.getStore();
  }

  enter(scope: RequestScope): void {
    this.scopes.set(scope.request, scope);
  }

  /** Runs `action` with `scope` as the current request. */
  run<T>(scope: RequestScope, action: () => T): T {
    return this.current.run(scope, action);
  }

  captureException(
    error: unknown,
    handled: boolean,
    tags?: Record<string, unknown> | null,
    scope: RequestScope | undefined = this.scope(),
  ): void {
    const { exceptions, beforeSend } = this.settings;
    if (error === null || error === undefined || !exceptions.enabled) return;
    try {
      if (typeof error === "object" || typeof error === "function") {
        if (this.sentErrors.has(error) || this.isExcluded(error)) return;
        this.sentErrors.add(error);
      }
      if (scope) scope.exceptionSent = true;
      const event = filterException(
        {
          ...describeError(error, exceptions),
          traceId: trace.getActiveSpan()?.spanContext().traceId ?? scope?.traceId ?? "",
          path: scope?.path ?? null,
          route: scope?.route ?? null,
          method: scope?.method ?? null,
          user: scope?.user ?? null,
          tags: scope ? scope.tagsWith(tags) : limitTags(Object.entries(tags ?? {})),
          handled,
        },
        beforeSend,
        this.log,
      );
      if (event) this.sender.enqueue("exceptionEvents", event);
    } catch (failure) {
      this.log.warn(`an error could not be collected: ${messageOf(failure)}`);
    }
  }

  /**
   * An error that reached the framework. The app may answer it with a 4xx, by the status of the error or in
   * an error handler of its own: that is an answer and not a failure, so it is only sent with the response.
   */
  unhandledError(error: unknown, scope: RequestScope | undefined): void {
    if (scope && !scope.closed) scope.unhandled.add(error);
    else if (!isClientError(error)) this.captureException(error, false, null, scope);
  }

  /** Call it when the response is over. */
  sendUnhandled(scope: RequestScope, response: ServerResponse): void {
    scope.closed = true;
    for (const error of scope.unhandled)
      // Without an answer, because the client went away, the error itself has to tell.
      if (!isClientError(response.headersSent ? response : error))
        this.captureException(error, false, null, scope);
    scope.unhandled.clear();
  }

  captureHttp(event: HttpEvent): void {
    const filtered = filterHttp(event, this.settings.beforeSend, this.log);
    if (filtered) this.sender.enqueue("httpEvents", filtered);
  }

  /** Runs the check that was just registered under this name. */
  watchHealth(name: string): void {
    if (this.settings.health.enabled) this.health.watch(name);
  }

  /** Whether the dashboard wants entries of this level: in `category`, or without it in any. */
  allowsLog(level: LogLevel, category?: string): boolean {
    return this.logRules.current.allows(level, category);
  }

  /** Ask `allowsLog` first. `trace` is that of the code that logs. */
  captureLog(input: LogInput, trace = this.trace()): void {
    const { bodyRules, settings } = this;
    this.sender.enqueue("logEvents", buildLogEvent(input, bodyRules.masker, settings.exceptions, trace));
  }

  /** What ties a log entry to the request it was written in. */
  trace(): { traceId: string | null; spanId: string | null } {
    const span = trace.getActiveSpan()?.spanContext();
    return { traceId: span?.traceId ?? this.scope()?.traceId ?? null, spanId: span?.spanId ?? null };
  }

  /** Keeps `work` in sight of close(). */
  track(work: Promise<void>): void {
    const tracked = work
      .catch((error: unknown) => this.log.warn(`a request could not be collected: ${messageOf(error)}`))
      .finally(() => this.pending.delete(tracked));
    this.pending.add(tracked);
  }

  private isExcluded(error: object): boolean {
    const { excludedTypes } = this.settings.exceptions;
    return (
      excludedTypes.length > 0 &&
      (excludedTypes.includes(errorType(error)) || excludedTypes.includes(error.constructor?.name))
    );
  }

  // Only watches: whether the process ends is still up to Node and the app.
  private readonly onUncaught = (error: unknown): void => this.captureException(error, false);

  // The process is about to end and nothing asynchronous runs any more.
  private readonly sendNow = (): void => {
    const events = this.sender.takeRemaining();
    const spans = this.tracing?.takeRemaining() ?? [];
    sendBeforeExit(
      this.connection,
      [
        ...events.map((body) => ({ path: BATCH_PATH, type: "application/json", body })),
        ...spans.map((body) => ({ path: TRACES_PATH, type: "application/x-protobuf", body })),
      ],
      this.log,
    );
  };

  // A listener replaces the default of ending the process, so that is done here, unless the app has a
  // listener of its own and decides itself.
  private readonly onSignal = (signal: NodeJS.Signals): void => {
    if (process.listenerCount(signal) > 1) return;
    this.sendNow();
    process.off(signal, this.onSignal);
    process.kill(process.pid, signal);
  };
}
