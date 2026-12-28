import { get, request as namedRequest } from "node:http";
import * as http from "node:http";
import { context, propagation, trace } from "@opentelemetry/api";
import express from "express";
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import { afterEach, describe, expect, it } from "vitest";
import { metriquee } from "../src/express.js";
import { parseConnectionString } from "../src/connection.js";
import { captureException, close } from "../src/index.js";
import { Masker } from "../src/masking.js";
import { resolveOptions } from "../src/options.js";
import { Tracing } from "../src/tracing.js";
import { testApp } from "./app.js";
import { decodeSpans } from "./otlp.mjs";

const app = testApp();
const SERVER = 2;
const CLIENT = 3;
const TRACE = "0af7651916cd43dd8448eb211c80319c";
const PARENT = "b7ad6b7169203331";

const read = async (url: string, headers: Record<string, string> = {}) =>
  (await fetch(url, { headers })).text();
/** With `http.request`, which only some of the tests want to go through. */
const viaHttp = (send: typeof get, url: string) =>
  new Promise<void>((resolve, reject) => {
    send(url, (response) => response.resume().on("end", resolve))
      .on("error", reject)
      .end();
  });

describe("incoming requests", () => {
  it("get a span whose trace id is that of the events", async () => {
    app.start({ tracing: { outgoingHttp: false }, environment: "test", release: "1.2.3", host: "box" });
    const url = await app.serve((_, res) => {
      console.log("in the request");
      captureException(new Error("handled"));
      res.end();
    });
    await read(`${url}/orders/5`);

    const { spans, http, exceptions, logs } = await app.sent();
    expect(spans).toHaveLength(1);
    const [span] = spans;
    expect(span).toMatchObject({ name: "GET", kind: SERVER, parentSpanId: "" });
    expect(span!.attributes).toMatchObject({ "url.path": "/orders/5", "http.response.status_code": 200 });
    expect(span!.resource).toMatchObject({
      "service.name": "@metriquee/node",
      "service.version": "1.2.3",
      "deployment.environment.name": "test",
      "host.name": "box",
    });
    expect(http[0]!.traceId).toBe(span!.traceId);
    expect(exceptions[0]!.traceId).toBe(span!.traceId);
    expect(logs[0]).toMatchObject({ traceId: span!.traceId, spanId: span!.spanId });
  });

  it("continue the trace of the caller, whatever the sample rate", async () => {
    app.start({ tracing: { outgoingHttp: false, sampleRate: 0 } });
    const url = await app.serve((_, res) => res.end());
    await read(`${url}/new`);
    await read(`${url}/sampled`, { traceparent: `00-${TRACE}-${PARENT}-01` });
    await read(`${url}/unsampled`, { traceparent: `00-${TRACE}-${PARENT}-00` });

    const { spans, http } = await app.sent();
    expect(spans.map((s) => [s.attributes["url.path"], s.traceId, s.parentSpanId])).toEqual([
      ["/sampled", TRACE, PARENT],
    ]);
    // Without a span too, the events carry the id.
    expect(http.map((e) => e.traceId)).toEqual([expect.stringMatching(/^[0-9a-f]{32}$/), TRACE, TRACE]);
  });

  it("are not traced on an excluded path", async () => {
    app.start({ http: { excludedPaths: ["/Health"] }, tracing: { outgoingHttp: false } });
    const url = await app.serve((_, res) => res.end());
    await read(`${url}/health/live`);
    await read(`${url}/orders`);

    expect((await app.sent()).spans.map((s) => s.attributes["url.path"])).toEqual(["/orders"]);
  });
});

it("names the span after the route", async () => {
  app.start({ tracing: { outgoingHttp: false } });
  const server = express();
  server.use(metriquee());
  server.get("/orders/:id", (_, res) => void res.send("order"));
  await read(`${await app.serve(server)}/orders/5`);

  const [span] = (await app.sent()).spans;
  expect(span!.name).toBe("GET /orders/{id}");
  expect(span!.attributes["http.route"]).toBe("/orders/{id}");
});

describe("outgoing requests", () => {
  it.each([
    ["fetch", read],
    ["http.get", (url: string) => viaHttp(http.get, url)],
    ["a named import of get", (url: string) => viaHttp(get, url)],
    ["a named import of request", (url: string) => viaHttp(namedRequest as typeof get, url)],
  ])("with %s get a span and pass the trace on", async (_, send) => {
    app.start();
    const inner = await app.serve((_, res) => res.end());
    const outer = await app.serve((_, res) => void send(`${inner}/inner`).then(() => res.end()));
    await read(`${outer}/outer`);

    const { spans } = await app.sent();
    const server = (path: string) =>
      spans.find((s) => s.kind === SERVER && s.attributes["url.path"] === path)!;
    const client = spans.find((s) => s.kind === CLIENT && s.attributes["url.full"] === `${inner}/inner`)!;
    expect(client.parentSpanId).toBe(server("/outer").spanId);
    expect(server("/inner").parentSpanId).toBe(client.spanId);
    expect(server("/inner").traceId).toBe(server("/outer").traceId);
  });

  it("of the SDK itself are not traced", async () => {
    app.start({ batch: { flushIntervalSeconds: 0.1 } });
    const url = await app.serve((_, res) => res.end());
    await read(`${url}/orders`);
    await new Promise((resolve) => setTimeout(resolve, 300));
    await app.sent();

    expect(app.ingest.requests.length).toBeGreaterThan(2);
    expect(app.ingest.requests.filter((r) => r.headers["traceparent"])).toEqual([]);
    expect(app.ingest.spans.filter((s) => s.kind === CLIENT).map((s) => s.attributes["url.full"])).toEqual([
      `${url}/orders`,
    ]);
  });
});

it("masks the query of every address", async () => {
  app.start();
  const inner = await app.serve((_, res) => res.end());
  const outer = await app.serve(
    (_, res) =>
      void viaHttp(http.get, `${inner}/a?password=secret1&page=1`)
        .then(() => read(`${inner}/b?password=secret2&page=2`))
        .then(() => res.end()),
  );
  await read(`${outer}/outer?password=secret3&page=3`);

  const { spans } = await app.sent();
  expect(spans.filter((s) => s.attributes["url.query"] ?? s.attributes["url.full"])).toHaveLength(6);
  const text = JSON.stringify(spans);
  expect(text).not.toContain("secret");
  for (const page of [1, 2, 3]) expect(text).toContain(`page=${page}`);
});

it("sends the spans the app makes itself, inside the request", async () => {
  app.start({ tracing: { serviceName: "shop" } });
  const url = await app.serve((_, res) => {
    trace.getTracer("app").startActiveSpan("work", (span) => {
      span.end();
      res.end();
    });
  });
  await read(url);

  const { spans } = await app.sent();
  const server = spans.find((s) => s.kind === SERVER)!;
  expect(spans.find((s) => s.name === "work")).toMatchObject({
    traceId: server.traceId,
    parentSpanId: server.spanId,
    resource: { "service.name": "shop" },
  });
});

describe("sending", () => {
  it("is OTLP over HTTP with the ingest key, compressed", async () => {
    app.start();
    await read(await app.serve((_, res) => res.end()));
    await app.sent();

    const request = app.ingest.requests.find((r) => r.url === "/v1/traces")!;
    expect(request.method).toBe("POST");
    expect(request.headers).toMatchObject({
      "x-api-key": "test-key",
      "content-type": "application/x-protobuf",
      "content-encoding": "gzip",
    });
  });

  it("writes a failure once", async () => {
    app.ingest.state.tracesStatus = 401;
    app.start({ batch: { flushIntervalSeconds: 0.1, compressPayload: false } });
    const url = await app.serve((_, res) => res.end());
    for (let i = 0; i < 3; i++) {
      await read(url);
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    await app.sent();

    expect(app.ingest.requests.filter((r) => r.url === "/v1/traces").length).toBeGreaterThan(1);
    expect(app.stderr.match(/traces could not be sent/g)).toHaveLength(1);
  });
});

describe("what is left when the process ends", () => {
  const log = { debug() {}, info() {}, warn() {}, error() {} };
  const names = (bodies: Buffer[]) => bodies.flatMap(decodeSpans).map((s) => s.name);
  const make = (name: string) => trace.getTracer("app").startSpan(name).end();
  let tracing: Tracing;
  const start = () => {
    const { connectionString } = app.ingest;
    const options = {
      connectionString,
      batch: { flushIntervalSeconds: 0.1 },
      // The fake platform is in this process.
      http: { excludedPaths: ["/v1/traces"] },
      tracing: { outgoingHttp: false },
    };
    const connection = parseConnectionString(connectionString)!;
    tracing = new Tracing(resolveOptions(options, log), connection, new Masker(), () => undefined, log);
    tracing.start();
  };
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  afterEach(() => tracing.stop());

  it("is what waits and what is on its way", async () => {
    app.ingest.state.delayMs = 400;
    start();
    make("on its way");
    await wait(200);
    make("waiting");
    expect(names(tracing.takeRemaining())).toEqual(["on its way", "waiting"]);
  });

  it("is only what was not delivered", async () => {
    start();
    make("delivered");
    await wait(300);
    make("waiting");
    expect(names(tracing.takeRemaining())).toEqual(["waiting"]);
  });

  it("is dropped when the platform does not take spans", async () => {
    app.ingest.state.tracesStatus = 401;
    start();
    make("refused");
    await wait(300);
    make("waiting");
    expect(tracing.takeRemaining()).toEqual([]);
  });
});

it("warns when the app listens before init", async () => {
  // The fake platform listens in this process.
  app.start();
  expect(app.stderr).toContain("node --import ./instrument.js");
});

describe("off and on", () => {
  it("does nothing when it is off", async () => {
    app.start({ tracing: { enabled: false } });
    let header: unknown;
    const url = await app.serve((req, res) => {
      header = req.headers.traceparent;
      res.end();
    });
    await read(url);

    const { spans, http } = await app.sent();
    expect(spans).toEqual([]);
    expect(header).toBeUndefined();
    expect(http[0]!.traceId).toMatch(/^[0-9a-f]{32}$/);
  });

  it("works again after close", async () => {
    app.start();
    await close();
    app.start();
    await viaHttp(get, await app.serve((_, res) => res.end()));

    expect((await app.sent()).spans.map((s) => s.kind).sort()).toEqual([SERVER, CLIENT]);
  });
});

describe("an app with its own OpenTelemetry", () => {
  afterEach(() => {
    trace.disable();
    context.disable();
    propagation.disable();
  });

  it("keeps it", async () => {
    const exporter = new InMemorySpanExporter();
    trace.setGlobalTracerProvider(
      new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] }),
    );
    app.start();
    await read(await app.serve((_, res) => res.end()));
    trace.getTracer("app").startSpan("own").end();

    const { spans, http } = await app.sent();
    expect(spans).toEqual([]);
    expect(http).toHaveLength(1);
    expect(exporter.getFinishedSpans().map((s) => s.name)).toEqual(["own"]);
    expect(app.stderr).toContain("OpenTelemetry setup of its own");
  });
});
