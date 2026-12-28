import type { IncomingMessage } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { context, propagation, trace, type Span } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import {
  CompositePropagator,
  ExportResultCode,
  W3CBaggagePropagator,
  W3CTraceContextPropagator,
  type ExportResult,
} from "@opentelemetry/core";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-proto";
import { HttpInstrumentation, type HttpInstrumentationConfig } from "@opentelemetry/instrumentation-http";
import { UndiciInstrumentation } from "@opentelemetry/instrumentation-undici";
import { ProtobufTraceSerializer } from "@opentelemetry/otlp-transformer";
import { resourceFromAttributes } from "@opentelemetry/resources";
import {
  AlwaysOnSampler,
  BatchSpanProcessor,
  ParentBasedSampler,
  TraceIdRatioBasedSampler,
  TracerProvider,
  type ReadableSpan,
  type SpanExporter,
} from "@opentelemetry/sdk-trace";
import type { Connection } from "./connection.js";
import { messageOf, type Diagnostics } from "./diagnostics.js";
import { isExcludedPath } from "./http.js";
import type { Masker } from "./masking.js";
import type { Settings } from "./options.js";
import type { RequestScope } from "./scope.js";
import { state } from "./state.js";

export const TRACES_PATH = "/v1/traces";
const EXPORT_BATCH_SIZE = 512;

/** OpenTelemetry's instrumentations. They are made once in a process, see `startInstrumentations`. */
export interface Instrumentations {
  http: HttpInstrumentation | null;
  undici: UndiciInstrumentation | null;
}

/**
 * Sets up the official OpenTelemetry SDK: spans of incoming and outgoing requests, W3C `traceparent`, and
 * OTLP to the platform. Spans the app makes with `@opentelemetry/api` are sent as well.
 */
export class Tracing {
  private provider: TracerProvider | undefined;
  private processor: BatchSpanProcessor | undefined;
  private readonly exporter: SpanSender;

  constructor(
    private readonly settings: Settings,
    connection: Connection,
    private readonly masker: Masker,
    /** The scope of this request only, undefined for a request the app sends. */
    private readonly scopeOf: (request: IncomingMessage) => RequestScope | undefined,
    private readonly log: Diagnostics,
  ) {
    this.exporter = new SpanSender(settings, connection, log);
  }

  /** Call it after Node's servers are patched, so that the span is there when the SDK sees the request. */
  start(): void {
    const { batch, tracing } = this.settings;
    const processor = new BatchSpanProcessor({
      exporter: this.exporter,
      scheduledDelayMillis: batch.flushIntervalSeconds * 1000,
      maxExportBatchSize: EXPORT_BATCH_SIZE,
      maxQueueSize: Math.max(batch.maxQueueSize, EXPORT_BATCH_SIZE),
      // The exporter has the real timeout.
      exportTimeoutMillis: batch.requestTimeoutSeconds * 1000 + 5_000,
    });
    const provider = new TracerProvider({
      // A request that comes with a trace follows the decision of its caller.
      sampler: new ParentBasedSampler({
        root:
          tracing.sampleRate >= 1 ? new AlwaysOnSampler() : new TraceIdRatioBasedSampler(tracing.sampleRate),
      }),
      resource: resourceFromAttributes(this.resource()),
      spanProcessors: [
        { ...NOTHING, onEnding: (span) => this.maskUrls(span as unknown as ReadableSpan & Span) },
        processor,
      ],
    });
    if (!trace.setGlobalTracerProvider(provider)) {
      this.log.warn(
        "the app has an OpenTelemetry setup of its own, so the SDK does not trace. Set `tracing: { enabled: false }`, " +
          "call init before that setup, and add an OTLP exporter for the platform to it",
      );
      return;
    }
    context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
    propagation.setGlobalPropagator(
      new CompositePropagator({ propagators: [new W3CTraceContextPropagator(), new W3CBaggagePropagator()] }),
    );
    this.provider = provider;
    this.processor = processor;
    this.startInstrumentations(provider);
  }

  /** Sends what is waiting and takes everything back. */
  async stop(): Promise<void> {
    if (!this.provider) return;
    const { http, undici } = state().instrumentations;
    http?.disable();
    undici?.disable();
    syncBuiltinESMExports();
    trace.disable();
    context.disable();
    propagation.disable();
    // The exporter has already written why it failed.
    await this.provider.shutdown().catch(() => {});
  }

  /** The spans that are not delivered yet, as request bodies, for the moment the process ends. */
  takeRemaining(): Buffer[] {
    // Runs up to the exporter without waiting for anything.
    return this.exporter.collect(() => void this.processor?.forceFlush().catch(() => {}));
  }

  private startInstrumentations(provider: TracerProvider): void {
    const { outgoingHttp } = this.settings.tracing;
    const config: HttpInstrumentationConfig = {
      disableOutgoingRequestInstrumentation: !outgoingHttp,
      ignoreIncomingRequestHook: (request) => isExcludedPath(request.url, this.settings),
      // The span ends with the response, when the framework has found the route.
      applyCustomAttributesOnSpan: (span, request) => {
        const route = this.scopeOf(request as IncomingMessage)?.route;
        if (!route) return;
        span.setAttribute("http.route", route);
        span.updateName(`${request.method} ${route}`);
      },
    };
    // A new instance would not patch: modules are given to an instrumentation only the first time they load.
    const shared = state().instrumentations;
    if (shared.http) {
      shared.http.setConfig(config);
      shared.http.enable();
    } else shared.http = new HttpInstrumentation(config);
    shared.http.setTracerProvider(provider);
    if (outgoingHttp) {
      if (shared.undici) shared.undici.enable();
      else shared.undici = new UndiciInstrumentation();
      shared.undici.setTracerProvider(provider);
    }
    // They patch a module when it is loaded, so load these again for the apps that have done it already. The
    // sync is for `import { request } from "node:http"`.
    process.getBuiltinModule("http");
    process.getBuiltinModule("https");
    syncBuiltinESMExports();
  }

  private resource(): Record<string, string> {
    const { environment, host, release, tracing } = this.settings;
    const attributes = {
      "service.name": tracing.serviceName,
      "service.version": release,
      "deployment.environment.name": environment,
      "host.name": host,
    };
    return Object.fromEntries(Object.entries(attributes).filter(([, value]) => value));
  }

  // Addresses are masked like those of the request events, whoever made the span: OpenTelemetry's own rules
  // know a few names only, and Next.js has none.
  private maskUrls(span: ReadableSpan & Span): void {
    for (const name of ["url.full", "http.url", "http.target"]) {
      const value = span.attributes[name];
      if (typeof value === "string" && value.includes("?"))
        span.setAttribute(name, this.masker.maskQuery(value));
    }
    const query = span.attributes["url.query"];
    if (typeof query === "string" && query) span.setAttribute("url.query", this.masker.maskPairs(query));
  }
}

const NOTHING = {
  onStart() {},
  onEnd() {},
  forceFlush: () => Promise.resolve(),
  shutdown: () => Promise.resolve(),
};

/** The official OTLP exporter, which also keeps what is on its way and writes a failure once. */
class SpanSender implements SpanExporter {
  private readonly exporter: OTLPTraceExporter;
  private readonly inFlight = new Set<ReadableSpan[]>();
  private collected: ReadableSpan[][] | undefined;
  private failing = false;

  constructor(
    settings: Settings,
    connection: Connection,
    private readonly log: Diagnostics,
  ) {
    type Config = NonNullable<ConstructorParameters<typeof OTLPTraceExporter>[0]>;
    this.exporter = new OTLPTraceExporter({
      url: connection.baseUrl + TRACES_PATH,
      headers: { "X-Api-Key": connection.key },
      timeoutMillis: settings.batch.requestTimeoutSeconds * 1000,
      // The enum of a package this one does not depend on.
      compression: (settings.batch.compressPayload ? "gzip" : "none") as NonNullable<Config["compression"]>,
    });
  }

  export(spans: ReadableSpan[], done: (result: ExportResult) => void): void {
    if (this.collected) {
      this.collected.push(spans);
      return done({ code: ExportResultCode.SUCCESS });
    }
    this.inFlight.add(spans);
    this.exporter.export(spans, (result) => {
      this.inFlight.delete(spans);
      const failed = result.code !== ExportResultCode.SUCCESS;
      if (failed && !this.failing) this.log.warn(`traces could not be sent: ${messageOf(result.error)}`);
      if (!failed && this.failing) this.log.info("traces are sent again");
      this.failing = failed;
      done(result);
    });
  }

  /** What is on its way and what `flush` exports, instead of sending it. */
  collect(flush: () => void): Buffer[] {
    // Unreachable: waiting for it would only delay the exit.
    if (this.failing) return [];
    this.collected = [...this.inFlight];
    try {
      flush();
      return this.collected.flatMap((spans) => {
        const body = ProtobufTraceSerializer.serializeRequest(spans);
        return body ? [Buffer.from(body)] : [];
      });
    } finally {
      this.collected = undefined;
      this.inFlight.clear();
    }
  }

  shutdown(): Promise<void> {
    return this.exporter.shutdown();
  }
}
