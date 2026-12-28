import { randomUUID } from "node:crypto";
import { availableParallelism } from "node:os";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import type { MetricsEvent } from "./events.js";

/** How often Node looks at the event loop. */
const RESOLUTION_MS = 10;

/** Samples the process every `intervalSeconds`: what it used since the sample before. */
export class MetricsCollector {
  // It measures the time between two looks, so the pause between them is in every value.
  private readonly delay = monitorEventLoopDelay({ resolution: RESOLUTION_MS });
  private timer: NodeJS.Timeout | undefined;
  private at = 0;
  private cpu = process.cpuUsage();
  private requests = 0;

  constructor(
    private readonly intervalSeconds: number,
    /** Requests since the start of the SDK. */
    private readonly requestCount: () => number,
    private readonly publish: (event: MetricsEvent) => void,
  ) {}

  start(): void {
    this.delay.enable();
    this.at = performance.now();
    this.cpu = process.cpuUsage();
    this.requests = this.requestCount();
    this.timer = setInterval(() => this.publish(this.sample()), this.intervalSeconds * 1000).unref();
  }

  stop(): void {
    clearInterval(this.timer);
    this.delay.disable();
  }

  sample(): MetricsEvent {
    const now = performance.now();
    const elapsedMs = Math.max(now - this.at, 1);
    const cpu = process.cpuUsage();
    const cpuMs = (cpu.user - this.cpu.user + cpu.system - this.cpu.system) / 1000;
    const requests = this.requestCount();
    const memory = process.memoryUsage();
    const event: MetricsEvent = {
      id: randomUUID(),
      timestamp: new Date().toISOString(),
      cpuProcessPercent: ((cpuMs / elapsedMs) * 100) / availableParallelism(),
      workingSetBytes: memory.rss,
      managedHeapBytes: memory.heapUsed,
      requestsPerSecond: ((requests - this.requests) * 1000) / elapsedMs,
      // Without a look at the event loop there is no value: the fields are left out, never null.
      ...(this.delay.count > 0
        ? {
            eventLoopDelayMs: delayMs(this.delay.mean),
            eventLoopDelayP99Ms: delayMs(this.delay.percentile(99)),
          }
        : {}),
    };
    this.at = now;
    this.cpu = cpu;
    this.requests = requests;
    this.delay.reset();
    return event;
  }
}

function delayMs(nanoseconds: number): number {
  return Math.max(0, nanoseconds / 1e6 - RESOLUTION_MS);
}
