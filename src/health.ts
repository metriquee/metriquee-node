import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { messageOf, type Diagnostics } from "./diagnostics.js";
import type { HealthEntry, HealthEvent, HealthStatus } from "./events.js";

/**
 * What a check returns. Nothing or `true` is `Healthy`, `false` is `Unhealthy`; a check that throws is
 * `Unhealthy` with the message of the error.
 */
export type HealthCheckResult =
  | void
  | boolean
  | HealthStatus
  | { status: HealthStatus; description?: string | null; data?: Record<string, unknown> | null };

export type HealthCheck = () => HealthCheckResult | Promise<HealthCheckResult>;

export interface RegisteredCheck {
  run: HealthCheck;
  intervalSeconds: number;
}

/** From best to worst. */
const STATUSES: readonly HealthStatus[] = ["Healthy", "Degraded", "Unhealthy"];
const TICKS_PER_MS = 10_000;
const LONGEST_DURATION_MS = 24 * 3600 * 1000 - 1;

/**
 * Runs every check on its own interval and publishes the latest results together. Without checks it only
 * says that the process is alive.
 */
export class HealthPublisher {
  private readonly results = new Map<string, HealthEntry>();
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private publishTimer: NodeJS.Timeout | undefined;
  private stopped = false;

  constructor(
    private readonly intervalSeconds: number,
    /** The registered checks, which the app may add to at any time. */
    private readonly checks: ReadonlyMap<string, RegisteredCheck>,
    private readonly publish: (event: HealthEvent) => void,
    private readonly log: Diagnostics,
  ) {}

  start(): void {
    for (const name of this.checks.keys()) this.watch(name);
    this.publishTimer = setInterval(() => {
      const event = this.snapshot();
      if (event) this.publish(event);
    }, this.intervalSeconds * 1000).unref();
  }

  stop(): void {
    this.stopped = true;
    clearInterval(this.publishTimer);
    for (const timer of this.timers.values()) clearTimeout(timer);
  }

  /** Runs the check with this name now and then on its interval. */
  watch(name: string): void {
    clearTimeout(this.timers.get(name));
    const check = this.checks.get(name);
    if (check) void this.run(name, check);
  }

  /** Null while there are checks and none of them has a result yet. */
  snapshot(): HealthEvent | null {
    const event = { id: randomUUID(), timestamp: new Date().toISOString() };
    if (this.checks.size === 0) return { ...event, category: "self", status: "Healthy", entries: {} };
    if (this.results.size === 0) return null;
    const worst = Math.max(...[...this.results.values()].map(({ status }) => STATUSES.indexOf(status)));
    return {
      ...event,
      category: "custom",
      status: STATUSES[worst]!,
      entries: Object.fromEntries(this.results),
    };
  }

  private async run(name: string, check: RegisteredCheck): Promise<void> {
    const started = performance.now();
    let result: Pick<HealthEntry, "status" | "description" | "exceptionMessage" | "data">;
    try {
      result = { ...read(await check.run()), exceptionMessage: null };
    } catch (error) {
      result = { status: "Unhealthy", description: null, exceptionMessage: messageOf(error), data: null };
    }
    // Stopped, or replaced by another check with this name, while it ran.
    if (this.stopped || this.checks.get(name) !== check) return;

    const before = this.results.get(name)?.status ?? "Healthy";
    this.results.set(name, {
      ...result,
      duration: timeSpan(performance.now() - started),
      intervalSeconds: check.intervalSeconds,
      lastCheckedAt: new Date().toISOString(),
    });
    this.logChange(name, before, result);
    this.timers.set(name, setTimeout(() => void this.run(name, check), check.intervalSeconds * 1000).unref());
  }

  // Once for every change: a failing check would otherwise write a line on every run.
  private logChange(
    name: string,
    before: HealthStatus,
    {
      status,
      exceptionMessage,
      description,
    }: Pick<HealthEntry, "status" | "exceptionMessage" | "description">,
  ): void {
    if (status === before) return;
    if (status === "Healthy") this.log.info(`health check "${name}" recovered (was ${before})`);
    else
      this.log.warn(
        `health check "${name}" is ${status}: ${exceptionMessage ?? description ?? "no details"}`,
      );
  }
}

function read(result: HealthCheckResult): Pick<HealthEntry, "status" | "description" | "data"> {
  if (result === undefined || result === null || typeof result === "boolean")
    return { status: result === false ? "Unhealthy" : "Healthy", description: null, data: null };
  const { status, description, data } = typeof result === "string" ? { status: result } : result;
  return {
    // JavaScript callers can return anything; what is not understood must not look healthy.
    status: STATUSES.includes(status) ? status : "Unhealthy",
    description: description === undefined || description === null ? null : String(description),
    data: plain(data),
  };
}

/** `data` as it is now and as JSON can hold it: the platform rejects a batch where it is not an object. */
function plain(data: unknown): Record<string, unknown> | null {
  if (typeof data !== "object" || data === null) return null;
  try {
    const copy: unknown = JSON.parse(JSON.stringify(data));
    return typeof copy === "object" && !Array.isArray(copy) ? (copy as Record<string, unknown> | null) : null;
  } catch {
    // A cycle or a BigInt: the status matters more.
    return null;
  }
}

/** `hh:mm:ss.fffffff`, the way .NET writes a duration. */
export function timeSpan(ms: number): string {
  // Whole numbers, so that the parts always add up.
  const ticks = Math.round(Math.min(ms, LONGEST_DURATION_MS) * TICKS_PER_MS);
  const seconds = Math.floor(ticks / (1000 * TICKS_PER_MS));
  const pad = (value: number, length = 2) => String(value).padStart(length, "0");
  const [hours, minutes] = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60];
  return `${pad(hours)}:${pad(minutes)}:${pad(seconds % 60)}.${pad(ticks % (1000 * TICKS_PER_MS), 7)}`;
}
