import { availableParallelism } from "node:os";
import { describe, expect, it } from "vitest";
import { MetricsCollector } from "../src/metrics.js";
import { testApp } from "./app.js";

const app = testApp();
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const block = (ms: number) => {
  const end = performance.now() + ms;
  while (performance.now() < end);
};

describe("metrics", () => {
  it("are sent on their interval", async () => {
    app.start({ metrics: { intervalSeconds: 1 }, http: { excludedPaths: ["/api/logs", "/health"] } });
    const url = await app.serve((_, response) => response.end("ok"));
    for (const path of ["/", "/", "/", "/health"]) await (await fetch(url + path)).text();
    await wait(1_100);
    const { metrics } = await app.sent();
    expect(metrics).toEqual([
      {
        id: expect.stringMatching(/^[0-9a-f-]{36}$/),
        timestamp: expect.stringMatching(/^\d{4}-.*Z$/),
        cpuProcessPercent: expect.any(Number),
        workingSetBytes: expect.any(Number),
        managedHeapBytes: expect.any(Number),
        requestsPerSecond: expect.any(Number),
        eventLoopDelayMs: expect.any(Number),
        eventLoopDelayP99Ms: expect.any(Number),
      },
    ]);
    const [sample] = metrics;
    expect(sample!.requestsPerSecond).toBeGreaterThan(2);
    // A timer may fire a little early.
    expect(sample!.requestsPerSecond).toBeLessThan(3.1);
    expect(sample!.workingSetBytes).toBeGreaterThan(sample!.managedHeapBytes);
  });

  it("measure what happened since the sample before", async () => {
    let requests = 5;
    const collector = new MetricsCollector(
      60,
      () => requests,
      () => {},
    );
    collector.start();
    try {
      await wait(50);
      requests += 10;
      block(300);
      await wait(50);
      const busy = collector.sample();
      await wait(400);
      const idle = collector.sample();

      expect(busy.requestsPerSecond).toBeGreaterThan(5);
      expect(idle.requestsPerSecond).toBe(0);
      expect(busy.eventLoopDelayP99Ms).toBeGreaterThan(200);
      expect(idle.eventLoopDelayP99Ms).toBeLessThan(200);
      expect(busy.cpuProcessPercent * availableParallelism()).toBeGreaterThan(30);
      expect(idle.cpuProcessPercent).toBeLessThan(busy.cpuProcessPercent);
    } finally {
      collector.stop();
    }
  });

  it("are not sent when they are off", async () => {
    app.start({ metrics: { enabled: false, intervalSeconds: 1 } });
    await wait(1_100);
    expect((await app.sent()).metrics).toEqual([]);
  });
});
