// The events of POST /api/logs. The format is described in the SDK specification:
// https://github.com/metriquee/metriquee/tree/main/spec

/** The user a request belongs to. */
export interface MetriqueeUser {
  id?: string | null;
  email?: string | null;
  name?: string | null;
}

export type Tags = Record<string, string>;

export type BodyStatus = "full" | "truncated" | "binary" | "too_large" | "unmaskable";

export interface HttpEvent {
  id: string;
  timestamp: string;
  path: string;
  route: string | null;
  method: string;
  statusCode: number;
  durationMs: number;
  headers: Record<string, string[]>;
  traceId: string;
  requestSizeBytes: number | null;
  responseSizeBytes: number | null;
  requestBody: string | null;
  responseBody: string | null;
  requestBodyStatus: BodyStatus | null;
  responseBodyStatus: BodyStatus | null;
  requestContentType: string | null;
  responseContentType: string | null;
  user: MetriqueeUser | null;
  tags: Tags | null;
  sampleRate: number | null;
}

export interface InnerException {
  type: string;
  message: string;
  stackTrace: string | null;
  innerException: InnerException | null;
}

export interface ExceptionEvent {
  id: string;
  timestamp: string;
  type: string;
  message: string;
  stackTrace: string;
  innerException: InnerException | null;
  traceId: string;
  path: string | null;
  route: string | null;
  method: string | null;
  user: MetriqueeUser | null;
  tags: Tags | null;
  handled: boolean;
}

/** Fields another runtime has are left out, never sent as null: older servers reject a null there. */
export interface MetricsEvent {
  id: string;
  timestamp: string;
  cpuProcessPercent: number;
  workingSetBytes: number;
  managedHeapBytes: number;
  requestsPerSecond: number;
  eventLoopDelayMs?: number;
  eventLoopDelayP99Ms?: number;
}

export type HealthStatus = "Healthy" | "Degraded" | "Unhealthy";

export interface HealthEntry {
  status: HealthStatus;
  description: string | null;
  exceptionMessage: string | null;
  data: Record<string, unknown> | null;
  duration: string;
  intervalSeconds: number;
  lastCheckedAt: string;
}

export interface HealthEvent {
  id: string;
  timestamp: string;
  category: "self" | "custom";
  status: HealthStatus;
  entries: Record<string, HealthEntry>;
}

export type LogLevel = "Trace" | "Debug" | "Information" | "Warning" | "Error" | "Critical";

export interface LogEvent {
  id: string;
  timestamp: string;
  level: LogLevel;
  category: string;
  message: string;
  messageTemplate: string | null;
  properties: Record<string, string> | null;
  exceptionType: string | null;
  exception: string | null;
  traceId: string | null;
  spanId: string | null;
}

/** Every kind of event, by the name of its list in the batch. */
export interface EventLists {
  httpEvents: HttpEvent;
  exceptionEvents: ExceptionEvent;
  metricsEvents: MetricsEvent;
  healthEvents: HealthEvent;
  logEvents: LogEvent;
}

export type EventKind = keyof EventLists;

export const EVENT_KINDS: readonly EventKind[] = [
  "httpEvents",
  "exceptionEvents",
  "metricsEvents",
  "healthEvents",
  "logEvents",
];
