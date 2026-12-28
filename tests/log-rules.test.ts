import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LogLevel } from "../src/events.js";
import { buildLogEvent, maskedCopy } from "../src/log-entry.js";
import { DEFAULT_LOG_RULES, LogRules, type LogRule } from "../src/log-rules.js";
import { DEFAULT_MASKED_FIELDS, DEFAULT_SENSITIVE_HEADERS, Masker } from "../src/masking.js";
import { RemoteLogRules } from "../src/remote-log-rules.js";
import type { TransportResponse } from "../src/transport.js";
import { fixtures, text, type LongText } from "./fixtures.js";

const masker = new Masker(DEFAULT_MASKED_FIELDS, DEFAULT_SENSITIVE_HEADERS);
const stack = { includeStackTrace: true, maxStackTraceLines: 100 };
const noTrace = { traceId: null, spanId: null };

describe("log rules", () => {
  type Input = { rules: LogRule[] | null; category: string; level: LogLevel };
  it.each(fixtures<Input, boolean>("log-rules"))("$name", ({ input, expected }) => {
    const rules = new LogRules(input.rules ?? DEFAULT_LOG_RULES);
    // The second answer comes from the cache.
    expect(rules.allows(input.level, input.category)).toBe(expected);
    expect(rules.allows(input.level, input.category)).toBe(expected);
    if (expected) expect(rules.allows(input.level)).toBe(true);
  });

  it("knows when no category is sent at a level", () => {
    expect(new LogRules([]).allows("Debug")).toBe(false);
    expect(new LogRules([{ category: "", level: "Error" }]).allows("Warning")).toBe(false);
    expect(new LogRules([{ category: "Orders", level: "Debug" }]).allows("Debug")).toBe(true);
  });

  it("survives rules of any shape", () => {
    const rules = new LogRules([null, 5, {}, { level: "debug" }, { category: "A", level: 3 }]);
    expect(rules.allows("Debug", "A")).toBe(true);
  });
});

describe("log entries", () => {
  type Input = { template: LongText; properties?: Record<string, LongText | number>; propertyCount?: number };
  type Expected = { message?: LongText; properties?: Record<string, LongText>; propertyCount?: number };
  it.each(fixtures<Input, Expected>("log-entries"))("$name", ({ input, expected }) => {
    const properties: Record<string, unknown> = {};
    for (const [name, value] of Object.entries(input.properties ?? {}))
      properties[name] = typeof value === "number" ? value : text(value);
    for (let i = 0; i < (input.propertyCount ?? 0); i++) properties[`P${i}`] = i;
    const template = text(input.template);
    const message = template.replace(/\{(\w+)\}/g, (_, name: string) => String(properties[name]));

    const event = buildLogEvent(
      { level: "Information", category: "Orders", message, template, properties },
      masker,
      stack,
      noTrace,
    );

    if (expected.message !== undefined) expect(event.message).toBe(text(expected.message));
    for (const [name, value] of Object.entries(expected.properties ?? {}))
      expect(event.properties?.[name]).toBe(text(value));
    if (expected.propertyCount !== undefined)
      expect(Object.keys(event.properties ?? {})).toHaveLength(expected.propertyCount);
  });

  it("copies objects without secrets, getters and endless depth", () => {
    const value: Record<string, unknown> = {
      user: { password: "hunter2", name: "dev" },
      when: new Date(0),
      map: new Map([["token", "abc"]]),
      get boom(): string {
        throw new Error("never read");
      },
    };
    value.self = value;
    const copy = buildLogEvent(
      { level: "Information", category: "x", message: "", properties: { value } },
      masker,
      stack,
      noTrace,
    ).properties!.value!;
    expect(copy).toContain('"password":"***"');
    expect(copy).toContain('"boom":"[Getter]"');
    expect(copy).toContain("1970-01-01T00:00:00.000Z");
    expect(copy).not.toContain("hunter2");
    expect(String(maskedCopy(new Map([["token", "abc"]]), masker))).not.toContain("abc");
  });
});

describe("rules from the platform", () => {
  let answers: (TransportResponse | Error)[];
  let asked: (string | undefined)[];
  let rules: RemoteLogRules;
  const debug = vi.fn();

  beforeEach(() => {
    vi.useFakeTimers();
    debug.mockClear();
    asked = [];
    rules = new RemoteLogRules(
      {
        async getLogConfig(etag) {
          asked.push(etag);
          const answer = answers.shift()!;
          if (answer instanceof Error) throw answer;
          return answer;
        },
      },
      { debug, info: debug, warn: debug, error: debug },
    );
  });

  afterEach(() => {
    rules.stop();
    vi.useRealTimers();
  });

  const levels = (level: string, etag: string) => ({
    status: 200,
    etag,
    body: JSON.stringify({ version: "1", logLevels: [{ category: "", level }] }),
  });

  it("reads them at the start and every minute, and keeps the last ones when that fails", async () => {
    answers = [
      levels("Error", '"1"'),
      { status: 304 },
      new Error("offline"),
      { status: 200, etag: '"2"', body: "{}" },
      { status: 500 },
      levels("Debug", '"3"'),
    ];
    rules.start();
    await vi.advanceTimersByTimeAsync(0);
    for (let i = 0; i < 4; i++) {
      expect(rules.current.allows("Warning", "a")).toBe(false);
      await vi.advanceTimersByTimeAsync(60_000);
    }
    expect(rules.current.allows("Warning", "a")).toBe(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(rules.current.allows("Debug", "a")).toBe(true);
    expect(asked).toEqual([undefined, '"1"', '"1"', '"1"', '"1"', '"1"']);
    expect(debug).toHaveBeenCalledTimes(3);
  });

  it("stops", async () => {
    answers = [levels("Error", '"1"')];
    rules.start();
    await vi.advanceTimersByTimeAsync(0);
    rules.stop();
    await vi.advanceTimersByTimeAsync(300_000);
    expect(asked).toHaveLength(1);
  });
});
