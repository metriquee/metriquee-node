import { once } from "node:events";
import * as http from "node:http";
import { connect, type AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { captureException, close, init, setTag, setUser, type MetriqueeOptions } from "../src/index.js";
import { fakeIngest } from "./fake-ingest.js";

let ingest: Awaited<ReturnType<typeof fakeIngest>>;
let servers: http.Server[];
let stderr: string;

beforeEach(async () => {
  ingest = await fakeIngest();
  servers = [];
  stderr = "";
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => ((stderr += String(chunk)), true));
});

afterEach(async () => {
  await close();
  for (const server of servers) {
    server.closeAllConnections();
    server.close();
  }
  await ingest.close();
  vi.restoreAllMocks();
});

const start = (options: MetriqueeOptions = {}) =>
  init({ connectionString: ingest.connectionString, ...options });

async function serve(handler: http.RequestListener): Promise<string> {
  const server = http.createServer(handler).listen(0, "127.0.0.1");
  servers.push(server);
  await once(server, "listening");
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** Everything sent, after the SDK was closed. */
async function sent() {
  // The response can reach the client before the server emits `close`.
  await new Promise((resolve) => setTimeout(resolve, 50));
  await close();
  return {
    http: ingest.batches.flatMap((batch) => batch.httpEvents),
    exceptions: ingest.batches.flatMap((batch) => batch.exceptionEvents),
  };
}

const post = (url: string, body: string | Uint8Array<ArrayBuffer>, headers: Record<string, string> = {}) =>
  fetch(url, { method: "POST", body, headers: { "content-type": "application/json", ...headers } });

describe("init", () => {
  it("does nothing without a connection string", async () => {
    init({ connectionString: "" });
    const url = await serve((_, res) => res.end("ok"));
    expect(await (await fetch(url)).text()).toBe("ok");
    captureException(new Error("x"));
    setTag("a", "b");
    await sent();
    expect(ingest.requests).toEqual([]);
  });

  it("throws on a malformed connection string, without the key in the message", () => {
    expect(() => init({ connectionString: "secret-key" })).toThrow(/connection string/i);
    expect(() => init({ connectionString: "secret-key" })).not.toThrow(/secret-key/);
  });

  it("keeps the first call", async () => {
    start({ environment: "first" });
    start({ environment: "second" });
    expect(stderr).toContain("init was called again");
    captureException(new Error("x"));
    await sent();
    expect(ingest.batches.map((batch) => batch.environment)).toEqual(["first"]);
  });

  it("starts again after close", async () => {
    start();
    await close();
    start();
    const url = await serve((_, res) => res.end());
    await fetch(url);
    expect((await sent()).http).toHaveLength(1);
  });

  it("uses the default for a number that makes no sense", async () => {
    start({ batch: { flushIntervalSeconds: Number.NaN, maxBatchSize: -1 } });
    expect(stderr).toContain("batch.flushIntervalSeconds");
    expect(stderr).toContain("batch.maxBatchSize");
  });
});

describe("requests", () => {
  it("sends what is known about a request", async () => {
    start({ environment: "test", release: "1.2.3", host: "box" });
    const url = await serve((req, res) => {
      req.resume();
      req.on("end", () => res.writeHead(201, { "Content-Type": "text/plain" }).end("héllo"));
    });
    await post(`${url}/api/caf%C3%A9?token=1`, '{"a":1}', { authorization: "Bearer x" });
    const { http: events } = await sent();
    expect(ingest.batches[0]).toMatchObject({ environment: "test", release: "1.2.3", host: "box" });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      path: "/api/café",
      route: null,
      method: "POST",
      statusCode: 201,
      requestSizeBytes: 7,
      responseSizeBytes: 6,
      requestBody: null,
      responseBody: null,
      requestContentType: "application/json",
      responseContentType: "text/plain",
      user: null,
      tags: null,
      sampleRate: null,
    });
    expect(events[0]!.headers.authorization).toEqual(["***"]);
    expect(events[0]!.traceId).toMatch(/^[0-9a-f]{32}$/);
  });

  it("sends masked bodies when asked to, and the app still gets them whole", async () => {
    start({ http: { captureRequestBody: true, captureResponseBody: true } });
    let received = "";
    const url = await serve(async (req, res) => {
      for await (const chunk of req) received += chunk;
      res.setHeader("content-type", "application/json");
      res.write('{"token":"t",');
      res.end('"ok":true}');
    });
    const response = await post(url, '{"password":"p","name":"n"}');
    expect(received).toBe('{"password":"p","name":"n"}');
    expect(await response.text()).toBe('{"token":"t","ok":true}');
    const { http: events } = await sent();
    expect(JSON.parse(events[0]!.requestBody!)).toEqual({ password: "***", name: "n" });
    expect(JSON.parse(events[0]!.responseBody!)).toEqual({ token: "***", ok: true });
    expect(events[0]).toMatchObject({ requestBodyStatus: "full", responseBodyStatus: "full" });
  });

  it("reads compressed bodies, up to the limit", async () => {
    start({ http: { captureRequestBody: true, captureResponseBody: true } });
    const url = await serve((req, res) => {
      req.resume();
      res.writeHead(200, ["Content-Type", "application/json", "Content-Encoding", "gzip"]);
      res.end(gzipSync(JSON.stringify({ big: "x".repeat(2 * 1024 * 1024) })));
    });
    await (
      await post(url, new Uint8Array(gzipSync('{"secret":"s"}')), { "content-encoding": "gzip" })
    ).text();
    const [event] = (await sent()).http;
    expect(event!.requestBody).toBe('{"secret":"***"}');
    expect(event!.responseBodyStatus).toBe("too_large");
  });

  it("does not send a compressed body it cannot read", async () => {
    start({ http: { captureRequestBody: true } });
    const url = await serve((req, res) => req.resume().on("end", () => res.end()));
    await post(url, "not gzip", { "content-encoding": "gzip" });
    expect((await sent()).http[0]).toMatchObject({ requestBodyStatus: "unmaskable" });
  });

  it("counts no body for HEAD", async () => {
    start();
    const url = await serve((_, res) => res.end("four"));
    await fetch(url, { method: "HEAD" });
    expect((await sent()).http[0]).toMatchObject({ method: "HEAD", responseSizeBytes: null });
  });

  it("leaves the excluded paths out, but not their errors", async () => {
    start({ http: { excludedPaths: ["/health"] } });
    const url = await serve((_, res) => {
      captureException(new Error("sick"));
      res.end();
    });
    await fetch(`${url}/Health/live`);
    const events = await sent();
    expect(events.http).toEqual([]);
    expect(events.exceptions[0]).toMatchObject({ path: "/Health/live", method: "GET" });
  });

  it("samples, but always sends failures", async () => {
    start({ http: { sampleRate: 0 } });
    const url = await serve((req, res) => {
      if (req.url === "/caught") captureException(new Error("x"));
      res.writeHead(req.url === "/500" ? 500 : 200).end();
    });
    for (const path of ["/ok", "/500", "/caught"]) await fetch(url + path);
    const { http: events } = await sent();
    expect(events.map((event) => [event.path, event.sampleRate])).toEqual([
      ["/500", null],
      ["/caught", null],
    ]);
  });

  it("reports a client that went away as 499", async () => {
    start();
    const url = await serve(() => {});
    const socket = connect(Number(new URL(url).port), "127.0.0.1");
    socket.write("GET /slow HTTP/1.1\r\nHost: x\r\n\r\n");
    await new Promise((resolve) => setTimeout(resolve, 50));
    socket.destroy();
    expect((await sent()).http[0]).toMatchObject({ path: "/slow", statusCode: 499 });
  });

  it("collects from a server created before init", async () => {
    const url = await serve((_, res) => res.end());
    start();
    await fetch(url);
    expect((await sent()).http).toHaveLength(1);
  });
});

describe("the request context", () => {
  it("keeps concurrent requests apart, also in stream listeners", async () => {
    start();
    const url = await serve((req, res) => {
      const id = req.url!.slice(1);
      setUser({ id });
      req.on("data", () => setTag("data", id));
      req.on("end", () => {
        setTag("end", id);
        setTimeout(() => {
          setTag("timer", id);
          captureException(new Error(id), { extra: true });
          res.end();
        }, 10);
      });
    });
    await Promise.all(["1", "2", "3", "4", "5"].map((id) => post(`${url}/${id}`, "{}")));
    const events = await sent();
    expect(events.http).toHaveLength(5);
    for (const event of events.http) {
      const id = event.path.slice(1);
      expect(event.user).toEqual({ id, email: null, name: null });
      expect(event.tags).toEqual({ data: id, end: id, timer: id });
      const error = events.exceptions.find((e) => e.message === id);
      expect(error).toMatchObject({ path: event.path, traceId: event.traceId, handled: true, user: { id } });
      expect(error!.tags).toEqual({ data: id, end: id, timer: id, extra: "true" });
    }
  });
});

describe("captureException", () => {
  it("sends an error once, and works outside a request", async () => {
    start();
    const error = new Error("once");
    captureException(error, { job: "nightly" });
    captureException(error);
    captureException(null);
    const { exceptions } = await sent();
    expect(exceptions).toHaveLength(1);
    expect(exceptions[0]).toMatchObject({
      path: null,
      method: null,
      traceId: "",
      tags: { job: "nightly" },
      user: null,
    });
  });

  it("leaves the excluded types out", async () => {
    start({ exceptions: { excludedTypes: ["TypeError"] } });
    captureException(new TypeError("x"));
    captureException(new RangeError("y"));
    expect((await sent()).exceptions.map((e) => e.type)).toEqual(["RangeError"]);
  });
});

describe("beforeSend", () => {
  it("changes and drops events", async () => {
    start({
      beforeSend(event) {
        if (event.kind === "exception") return false;
        event.path = "/changed";
        event.headers = {};
        event.tags.added = "yes";
        event.user = { id: "7" };
      },
    });
    const url = await serve((_, res) => {
      captureException(new Error("x"));
      res.end();
    });
    await fetch(`${url}/original`);
    const events = await sent();
    expect(events.exceptions).toEqual([]);
    expect(events.http[0]).toMatchObject({
      path: "/changed",
      headers: {},
      tags: { added: "yes" },
      user: { id: "7" },
    });
  });

  it("sends the event unchanged when it fails or is asynchronous", async () => {
    let asynchronous = false;
    start({
      beforeSend: ((event: { exceptionMessage: string }) => {
        event.exceptionMessage = "changed";
        if (asynchronous) return Promise.reject(new Error("later"));
        throw new Error("broken");
      }) as never,
    });
    captureException(new Error("one"));
    asynchronous = true;
    captureException(new Error("two"));
    expect((await sent()).exceptions.map((e) => e.message)).toEqual(["one", "two"]);
    expect(stderr).toContain("beforeSend failed");
  });
});
