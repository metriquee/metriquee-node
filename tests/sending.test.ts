import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Diagnostics } from "../src/diagnostics.js";
import type { HttpEvent } from "../src/events.js";
import { Sender } from "../src/sender.js";
import { TimeoutError, type Transport } from "../src/transport.js";
import { fixtures } from "./fixtures.js";

interface Response {
  status?: number;
  retryAfter?: number | { date: number };
  error?: "network" | "timeout";
}

interface Input {
  options?: {
    maxQueueSize?: number;
    maxPayloadBytes?: number;
    connectionString?: string;
  };
  actions: { at: number; enqueue?: number; bodyBytes?: number; shutdown?: boolean }[];
  responses?: Response[];
  afterwards?: Response;
  until: number;
}

interface Request {
  at: number;
  batch: string;
  events?: string[];
  eventCount?: number;
  dropped?: number;
}

interface Expected {
  requests?: Request[];
  requestTimes?: number[];
  logs?: string[];
}

interface Payload {
  batchId: string;
  droppedEvents?: number;
  httpEvents: HttpEvent[];
}

describe("sending", () => {
  beforeEach(() => void vi.useFakeTimers({ now: Date.UTC(2026, 0, 1) }));
  afterEach(() => void vi.useRealTimers());

  for (const { name, input, expected } of fixtures<Input, Expected>("sending")) {
    // What happens without a connection string is decided before a sender exists; see client.test.ts.
    if (input.options?.connectionString === "") continue;

    it(name, async () => {
      const start = Date.now();
      const requests: { at: number; payload: Payload }[] = [];
      const logs: string[] = [];
      const responses = [...(input.responses ?? [])];
      const transport: Transport = async (json) => {
        requests.push({ at: (Date.now() - start) / 1000, payload: JSON.parse(json.toString()) as Payload });
        const response = responses.shift() ?? input.afterwards ?? { status: 202 };
        if (response.error === "timeout") {
          await new Promise((resolve) => setTimeout(resolve, 10_000));
          throw new TimeoutError();
        }
        if (response.error) throw new Error("connect ECONNREFUSED");
        const { retryAfter } = response;
        return {
          status: response.status!,
          retryAfter:
            typeof retryAfter === "object"
              ? new Date(Date.now() + retryAfter.date * 1000).toUTCString()
              : retryAfter?.toString(),
        };
      };
      const sender = new Sender(senderOptions(input.options), transport, recordTo(logs), () => 0);
      sender.start();

      let next = 1;
      for (const action of input.actions) {
        await vi.advanceTimersByTimeAsync(action.at * 1000 - (Date.now() - start));
        for (let i = 0; i < (action.enqueue ?? 0); i++)
          sender.enqueue("httpEvents", httpEvent(next++, action.bodyBytes));
        if (action.shutdown) void sender.stop();
      }
      await vi.advanceTimersByTimeAsync(input.until * 1000 - (Date.now() - start));

      if (expected.requestTimes) expect(requests.map((r) => r.at)).toEqual(expected.requestTimes);
      if (expected.requests) {
        expect(requests.map(({ at, payload }) => describeRequest(at, payload))).toEqual(
          expected.requests.map(({ at, events, eventCount, dropped }) => ({
            at,
            events: events ?? eventCount,
            dropped: dropped ?? 0,
          })),
        );
        // The same label means the same batch with the same events; different labels mean different ones.
        const byLabel = new Map<string, Payload>();
        expected.requests.forEach(({ batch }, i) => {
          const { payload } = requests[i]!;
          const first = byLabel.get(batch);
          if (first) expect(payload).toEqual(first);
          else expect([...byLabel.values()].map((p) => p.batchId)).not.toContain(payload.batchId);
          byLabel.set(batch, payload);
        });
      }
      if (expected.logs) expect(logs).toEqual(expected.logs);

      function describeRequest(at: number, payload: Payload) {
        const index = requests.findIndex((r) => r.payload === payload);
        const paths = payload.httpEvents.map((e) => e.path);
        return {
          at,
          events: expected.requests?.[index]?.events ? paths : paths.length,
          dropped: payload.droppedEvents ?? 0,
        };
      }
    });
  }

  it("drops an event that cannot be written as JSON, not its batch", async () => {
    const sent: Payload[] = [];
    const logs: string[] = [];
    const sender = new Sender(
      senderOptions(),
      async (json) => {
        sent.push(JSON.parse(json.toString()) as Payload);
        return { status: 202 };
      },
      recordTo(logs),
    );
    sender.enqueue("httpEvents", { ...httpEvent(1), statusCode: 1n as unknown as number });
    sender.enqueue("httpEvents", httpEvent(2));
    await sender.stop();
    expect(sent.map((p) => p.httpEvents.map((e) => e.path))).toEqual([["/2"]]);
    expect(logs).toEqual(["Warning"]);
  });

  it("keeps the newest events when the queue stays full for long", async () => {
    const sent: string[] = [];
    const sender = new Sender(
      { ...senderOptions(), maxQueueSize: 50 },
      async (json) => {
        const payload = JSON.parse(json.toString()) as Payload;
        sent.push(...payload.httpEvents.map((e) => e.path), `dropped ${payload.droppedEvents}`);
        return { status: 202 };
      },
      recordTo([]),
    );
    for (let i = 1; i <= 5000; i++) sender.enqueue("httpEvents", httpEvent(i));
    await sender.stop();
    expect(sent).toEqual([...Array.from({ length: 50 }, (_, i) => `/${4951 + i}`), "dropped 4950"]);
  });
});

function senderOptions(options: Input["options"] = {}) {
  return {
    batchSize: 100,
    flushIntervalMs: 5000,
    maxQueueSize: options.maxQueueSize ?? 10_000,
    maxPayloadBytes: options.maxPayloadBytes ?? 2 * 1024 * 1024,
    environment: "test",
    release: "1.0.0",
    host: "box",
  };
}

function recordTo(logs: string[]): Diagnostics {
  return {
    debug: () => {},
    info: () => logs.push("Information"),
    warn: () => logs.push("Warning"),
    error: () => logs.push("Error"),
  };
}

function httpEvent(n: number, bodyBytes = 0): HttpEvent {
  return {
    id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
    timestamp: new Date().toISOString(),
    path: `/${n}`,
    route: null,
    method: "GET",
    statusCode: 200,
    durationMs: 1,
    headers: {},
    traceId: "",
    requestSizeBytes: null,
    responseSizeBytes: null,
    requestBody: bodyBytes ? "x".repeat(bodyBytes) : null,
    responseBody: null,
    requestBodyStatus: null,
    responseBodyStatus: null,
    requestContentType: null,
    responseContentType: null,
    user: null,
    tags: null,
    sampleRate: null,
  };
}
