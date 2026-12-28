import { readFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { DEFAULT_CONTENT_TYPES } from "./body.js";
import { parseConnectionString, type Connection } from "./connection.js";
import type { Diagnostics } from "./diagnostics.js";
import type { BeforeSend } from "./before-send.js";
import { DEFAULT_MASKED_FIELDS, DEFAULT_SENSITIVE_HEADERS } from "./masking.js";

/**
 * A list with defaults. An array is added to the defaults; a function gets the defaults and returns the
 * whole list, for the rare case where one of them has to go.
 */
export type ListOption = readonly string[] | ((defaults: readonly string[]) => readonly string[]);

export interface BatchOptions {
  /** Events in one request. Default 100. */
  maxBatchSize?: number;
  /** The longest an event waits before it is sent. Default 5. */
  flushIntervalSeconds?: number;
  /** Events kept in memory while the platform is unreachable; then the oldest are dropped. Default 10 000. */
  maxQueueSize?: number;
  /** Uncompressed JSON in one request; a larger batch is split. Default 2, at most 10. */
  maxPayloadSizeMb?: number;
  /** Default 10. */
  requestTimeoutSeconds?: number;
  /** Send with gzip. Default true. */
  compressPayload?: boolean;
}

export interface HttpOptions {
  /** Default true. */
  enabled?: boolean;
  /** Send the bodies of requests, masked. Default false. */
  captureRequestBody?: boolean;
  /** Send the bodies of responses, masked. Default false. */
  captureResponseBody?: boolean;
  /** How much of a body is sent. Default 32 KB, at most 128 KB. */
  maxBodyBytes?: number;
  /** Path prefixes that are not collected and not traced, compared without regard to case. */
  excludedPaths?: readonly string[];
  /** Headers whose value is replaced with `***`. An array is added to the defaults. */
  sensitiveHeaders?: ListOption;
  /** Names masked in bodies, query strings, headers and log properties. An array is added to the defaults. */
  maskedFields?: ListOption;
  /** Content types whose body is sent as text. An array is added to the defaults. */
  contentTypes?: ListOption;
  /** The share of requests that is sent, 0 to 1. Failed requests are always sent. Default 1. */
  sampleRate?: number;
}

export interface ExceptionOptions {
  /** Default true. */
  enabled?: boolean;
  /** Default true. */
  includeStackTrace?: boolean;
  /** Default 100; 0 keeps the whole stack. */
  maxStackTraceLines?: number;
  /** Error names (`error.name` or the class) that are not sent. */
  excludedTypes?: readonly string[];
}

export interface LogOptions {
  /**
   * Send what the app writes with `console`, pino, winston and the logger of NestJS. The levels are set in
   * the dashboard. Default true.
   */
  enabled?: boolean;
}

export interface MetricsOptions {
  /** Send CPU, memory, requests per second and the delay of the event loop. Default true. */
  enabled?: boolean;
  /** Default 30. */
  intervalSeconds?: number;
}

export interface HealthOptions {
  /** Run the checks added with `addHealthCheck` and send their results. Default true. */
  enabled?: boolean;
  /** How often the results are sent; every check runs on its own interval. Default 60. */
  intervalSeconds?: number;
}

export interface TracingOptions {
  /** Trace requests with OpenTelemetry, send the traces and pass `traceparent` on. Default true. */
  enabled?: boolean;
  /** Share of the traces that start in this app, 0 to 1. A request that comes with one follows it. Default 1. */
  sampleRate?: number;
  /** Spans for the requests the app sends, with `http`, `https` and `fetch`. Default true. */
  outgoingHttp?: boolean;
  /** Default `name` of the package.json in the working directory. */
  serviceName?: string | undefined;
}

export interface MetriqueeOptions {
  /**
   * `scheme://<ingest key>@host`, from the dashboard. Without it the SDK is off and the app works as if it
   * was not there; a malformed one throws.
   */
  connectionString?: string | null | undefined;
  /** Default `NODE_ENV`, or `production`. */
  environment?: string | undefined;
  /** The version of the app. Default `version` of the package.json in the working directory. */
  release?: string | undefined;
  /** Default the name of the machine. */
  host?: string | undefined;
  batch?: BatchOptions;
  http?: HttpOptions;
  exceptions?: ExceptionOptions;
  logs?: LogOptions;
  metrics?: MetricsOptions;
  health?: HealthOptions;
  tracing?: TracingOptions;
  /** Changes or drops (`return false`) a request or an error before it is sent. Must be synchronous. */
  beforeSend?: BeforeSend;
  /** Write what the SDK does to stderr. Default false. */
  debug?: boolean;
}

/** The options with every default filled in. */
export interface Settings {
  connection: Connection | null;
  environment: string;
  release: string;
  host: string;
  batch: Required<BatchOptions>;
  http: {
    enabled: boolean;
    captureRequestBody: boolean;
    captureResponseBody: boolean;
    maxBodyBytes: number;
    excludedPaths: string[];
    sensitiveHeaders: readonly string[];
    maskedFields: readonly string[];
    contentTypes: readonly string[];
    sampleRate: number;
  };
  exceptions: Required<ExceptionOptions>;
  logs: Required<LogOptions>;
  metrics: Required<MetricsOptions>;
  health: Required<HealthOptions>;
  tracing: { enabled: boolean; sampleRate: number; outgoingHttp: boolean; serviceName: string };
  beforeSend: BeforeSend | undefined;
}

const MAX_BODY_BYTES = 128 * 1024;
/** The platform rejects requests above it. */
const MAX_PAYLOAD_MB = 10;
export const DAY_SECONDS = 24 * 3600;

export function resolveOptions(options: MetriqueeOptions, log: Diagnostics): Settings {
  const {
    batch = {},
    http = {},
    exceptions = {},
    logs = {},
    metrics = {},
    health = {},
    tracing = {},
  } = options;

  // A number that makes no sense must not stop the app or make a busy loop.
  const number = (name: string, value: number | undefined, fallback: number, min: number, max = Infinity) => {
    if (value === undefined) return fallback;
    if (typeof value === "number" && value >= min) return Math.min(value, max);
    log.warn(`${name} must be a number of at least ${min}; ${fallback} is used`);
    return fallback;
  };

  return {
    connection: parseConnectionString(options.connectionString),
    environment: options.environment || process.env.NODE_ENV || "production",
    release: options.release || fromPackage("version"),
    host: options.host || hostname(),
    batch: {
      maxBatchSize: Math.floor(number("batch.maxBatchSize", batch.maxBatchSize, 100, 1)),
      flushIntervalSeconds: number("batch.flushIntervalSeconds", batch.flushIntervalSeconds, 5, 0.1, 3600),
      maxQueueSize: Math.floor(number("batch.maxQueueSize", batch.maxQueueSize, 10_000, 1)),
      maxPayloadSizeMb: number("batch.maxPayloadSizeMb", batch.maxPayloadSizeMb, 2, 0.01, MAX_PAYLOAD_MB),
      requestTimeoutSeconds: number(
        "batch.requestTimeoutSeconds",
        batch.requestTimeoutSeconds,
        10,
        0.1,
        3600,
      ),
      compressPayload: batch.compressPayload ?? true,
    },
    http: {
      enabled: http.enabled ?? true,
      captureRequestBody: http.captureRequestBody ?? false,
      captureResponseBody: http.captureResponseBody ?? false,
      maxBodyBytes: Math.floor(number("http.maxBodyBytes", http.maxBodyBytes, 32 * 1024, 1, MAX_BODY_BYTES)),
      excludedPaths: (http.excludedPaths ?? []).filter(Boolean).map((path) => path.toLowerCase()),
      sensitiveHeaders: list(http.sensitiveHeaders, DEFAULT_SENSITIVE_HEADERS),
      maskedFields: list(http.maskedFields, DEFAULT_MASKED_FIELDS),
      contentTypes: list(http.contentTypes, DEFAULT_CONTENT_TYPES),
      sampleRate: number("http.sampleRate", http.sampleRate, 1, 0, 1),
    },
    exceptions: {
      enabled: exceptions.enabled ?? true,
      includeStackTrace: exceptions.includeStackTrace ?? true,
      maxStackTraceLines: number("exceptions.maxStackTraceLines", exceptions.maxStackTraceLines, 100, 0),
      excludedTypes: exceptions.excludedTypes ?? [],
    },
    logs: { enabled: logs.enabled ?? true },
    metrics: {
      enabled: metrics.enabled ?? true,
      intervalSeconds: number("metrics.intervalSeconds", metrics.intervalSeconds, 30, 1, DAY_SECONDS),
    },
    health: {
      enabled: health.enabled ?? true,
      intervalSeconds: number("health.intervalSeconds", health.intervalSeconds, 60, 1, DAY_SECONDS),
    },
    tracing: {
      enabled: tracing.enabled ?? true,
      sampleRate: number("tracing.sampleRate", tracing.sampleRate, 1, 0, 1),
      outgoingHttp: tracing.outgoingHttp ?? true,
      serviceName: tracing.serviceName || fromPackage("name") || "unknown_service",
    },
    beforeSend: options.beforeSend,
  };
}

function list(option: ListOption | undefined, defaults: readonly string[]): readonly string[] {
  return typeof option === "function" ? option(defaults) : [...defaults, ...(option ?? [])];
}

/** A field of the app's package.json. */
function fromPackage(field: "name" | "version"): string {
  try {
    const { [field]: value } = JSON.parse(readFileSync(join(process.cwd(), "package.json"), "utf8")) as {
      [field: string]: unknown;
    };
    return typeof value === "string" ? value : "";
  } catch {
    return "";
  }
}
