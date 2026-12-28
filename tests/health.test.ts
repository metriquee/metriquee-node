import { describe, expect, it, vi } from "vitest";
import { stderrDiagnostics } from "../src/diagnostics.js";
import { addHealthCheck } from "../src/index.js";
import { HealthPublisher, timeSpan, type HealthCheck } from "../src/health.js";
import { testApp } from "./app.js";

const app = testApp();
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The entry of one check with this answer. */
async function entryOf(check: HealthCheck) {
  const checks = new Map([["check", { run: check, intervalSeconds: 60 }]]);
  const publisher = new HealthPublisher(60, checks, () => {}, stderrDiagnostics(false));
  publisher.start();
  expect(publisher.snapshot()).toBeNull();
  await wait(5);
  publisher.stop();
  const event = publisher.snapshot()!;
  expect(event.status).toBe(event.entries.check!.status);
  return event.entries.check!;
}

describe("health", () => {
  it("writes durations the way .NET does", () => {
    expect(timeSpan(0)).toBe("00:00:00.0000000");
    expect(timeSpan(12.3456)).toBe("00:00:00.0123456");
    expect(timeSpan(3_723_004.5)).toBe("01:02:03.0045000");
    expect(timeSpan(1e12)).toBe("23:59:59.9990000");
  });

  it("says that the process is alive without checks", async () => {
    app.start({ health: { intervalSeconds: 1 } });
    await wait(1_100);
    const { health } = await app.sent();
    expect(health).toEqual([
      {
        id: expect.stringMatching(/^[0-9a-f-]{36}$/),
        timestamp: expect.stringMatching(/^\d{4}-.*Z$/),
        category: "self",
        status: "Healthy",
        entries: {},
      },
    ]);
  });

  it("sends all checks together with the worst status", async () => {
    addHealthCheck("before init", () => {}, { intervalSeconds: 5 });
    app.start({ health: { intervalSeconds: 1 } });
    addHealthCheck("database", async () => ({ status: "Degraded", description: "slow", data: { ms: 900 } }));
    addHealthCheck("queue", () => {
      throw new Error("no connection");
    });
    await wait(1_100);
    const { health } = await app.sent();
    expect(health).toHaveLength(1);
    const common = {
      duration: expect.stringMatching(/^00:00:0\d\.\d{7}$/),
      lastCheckedAt: expect.stringMatching(/^\d{4}-.*Z$/),
    };
    expect(health[0]).toMatchObject({ category: "custom", status: "Unhealthy" });
    expect(health[0]!.entries).toEqual({
      "before init": {
        ...common,
        status: "Healthy",
        description: null,
        exceptionMessage: null,
        data: null,
        intervalSeconds: 5,
      },
      database: {
        ...common,
        status: "Degraded",
        description: "slow",
        exceptionMessage: null,
        data: { ms: 900 },
        intervalSeconds: 60,
      },
      queue: {
        ...common,
        status: "Unhealthy",
        description: null,
        exceptionMessage: "no connection",
        data: null,
        intervalSeconds: 60,
      },
    });
  });

  it.each<[string, unknown, object]>([
    ["true", true, { status: "Healthy" }],
    ["false", false, { status: "Unhealthy" }],
    ["a status", "Degraded", { status: "Degraded" }],
    ["an unknown status", { status: "fine" }, { status: "Unhealthy" }],
    ["data that is a list", { status: "Healthy", data: [1] }, { status: "Healthy", data: null }],
    ["data JSON cannot hold", { status: "Healthy", data: { n: 1n } }, { status: "Healthy", data: null }],
  ])("understands %s", async (_, result, expected) => {
    expect(await entryOf(() => result as never)).toMatchObject(expected);
  });

  it("runs a check on its own interval and writes one line for every change", async () => {
    const answers = [false, false, true, true];
    const check = vi.fn(() => answers.shift() ?? true);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      app.start({ health: { intervalSeconds: 3600 } });
      addHealthCheck("api", check, { intervalSeconds: 10 });
      await vi.advanceTimersByTimeAsync(9_000);
      expect(check).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(22_000);
      expect(check).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
    expect(app.stderr.match(/health check.*/g)).toEqual([
      'health check "api" is Unhealthy: no details',
      'health check "api" recovered (was Unhealthy)',
    ]);
  });

  it("replaces a check with the same name", async () => {
    const old = vi.fn(() => false);
    app.start({ health: { intervalSeconds: 1 } });
    addHealthCheck("api", old, { intervalSeconds: 1 });
    addHealthCheck("api", () => true);
    await wait(1_200);
    const { health } = await app.sent();
    expect(old).toHaveBeenCalledTimes(1);
    expect(health[0]!.entries.api).toMatchObject({ status: "Healthy", intervalSeconds: 60 });
  });

  it("runs nothing when it is off or there is no platform", async () => {
    const check = vi.fn();
    addHealthCheck("api", check);
    app.start({ health: { enabled: false } });
    addHealthCheck("other", check);
    await wait(20);
    expect((await app.sent()).health).toEqual([]);
    expect(check).not.toHaveBeenCalled();
  });

  it("refuses a check that can never work", () => {
    expect(() => addHealthCheck(" ", () => {})).toThrow("needs a name");
    expect(() => addHealthCheck("api", null as never)).toThrow("not a function");
    expect(() => addHealthCheck("api", () => {}, { intervalSeconds: 0 })).toThrow("greater than zero");
    expect(() => addHealthCheck("api", () => {}, { intervalSeconds: NaN })).toThrow("greater than zero");
  });
});
