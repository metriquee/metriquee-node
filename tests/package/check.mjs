// Checks the package as an app gets it: packed, installed with npm into an empty project, loaded as ESM, as
// CommonJS and as both at once, and in processes that end in every way a process can end.
//
//   npm run build && node tests/package/check.mjs

import assert from "node:assert/strict";
import { execSync, spawn } from "node:child_process";
import { once } from "node:events";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import { decodeSpans } from "../otlp.mjs";

const directory = mkdtempSync(join(tmpdir(), "metriquee-package-"));
const run = (command, cwd) =>
  execSync(command, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });

const entries = {
  "@metriquee/node": "init",
  "@metriquee/node/express": "metriquee",
  "@metriquee/node/fastify": "metriquee",
  "@metriquee/node/nestjs": "MetriqueeModule",
  "@metriquee/node/nextjs": "onRequestError",
};

// What the entry points need from the app, in the versions the tests use.
const { devDependencies } = JSON.parse(readFileSync("package.json", "utf8"));
const frameworks = [
  "@nestjs/common",
  "@nestjs/core",
  "@types/node",
  "@types/react",
  "fastify",
  "next",
  "pino",
  "react",
  "react-dom",
  "reflect-metadata",
  "rxjs",
  "typescript",
  "winston",
]
  .map((name) => `"${name}@${devDependencies[name]}"`)
  .join(" ");

const typed = `
  import { init, captureException, setTag, setUser, close } from "@metriquee/node";
  import { metriquee, metriqueeErrorHandler } from "@metriquee/node/express";
  import { metriquee as plugin } from "@metriquee/node/fastify";
  import { MetriqueeModule } from "@metriquee/node/nestjs";
  import { onRequestError } from "@metriquee/node/nextjs";
  import { fastify } from "fastify";
  init({ connectionString: "", http: { sampleRate: 0.5 }, beforeSend: (event) => event.kind !== "http" });
  void fastify().register(plugin);
  export const all = [onRequestError, captureException, setTag, setUser, close, metriquee(), metriqueeErrorHandler(), MetriqueeModule];
`;

const files = {
  "types.mts": typed,
  "types.cts": typed,
  "package.json": JSON.stringify({ name: "check", version: "3.2.1", private: true }),
  "instrument.mjs": `
    import { init } from "@metriquee/node";
    init({ connectionString: process.env.CONNECTION });`,
  // A check added through the other copy of the package, and an app that ends by itself after its work.
  "health.mjs": `
    import { addHealthCheck } from "@metriquee/node";
    addHealthCheck("check", () => {});
    setTimeout(() => {}, 1500);`,
  "health.cjs": `
    const { addHealthCheck } = require("@metriquee/node");
    addHealthCheck("check", () => {});
    setTimeout(() => {}, 1500);`,
  "every-second.cjs": `
    require("@metriquee/node").init({
      connectionString: process.env.CONNECTION,
      metrics: { intervalSeconds: 1 },
      health: { intervalSeconds: 1 },
    });`,
  "instrument.cjs": `
    require("@metriquee/node").init({ connectionString: process.env.CONNECTION });`,
  // One server that uses the CommonJS copy of the SDK, whichever copy was started.
  "server.cjs": `
    const { captureException, setTag } = require("@metriquee/node");
    const server = require("node:http").createServer((req, res) => {
      setTag("copy", "cjs");
      captureException(new Error("from the server"));
      res.end();
    });
    server.listen(0, "127.0.0.1", async () => {
      await (await fetch("http://127.0.0.1:" + server.address().port + "/hello")).text();
      server.close();
      server.closeAllConnections();
    });`,
  "server.mjs": `
    import { createServer } from "node:http";
    import { captureException, setTag } from "@metriquee/node";
    const server = createServer((req, res) => {
      setTag("copy", "esm");
      captureException(new Error("from the server"));
      res.end();
    });
    server.listen(0, "127.0.0.1", async () => {
      await (await fetch("http://127.0.0.1:" + server.address().port + "/hello")).text();
      server.close();
      server.closeAllConnections();
    });`,
  // Every entry point, in both formats.
  "entries.mjs": `
    import "reflect-metadata";
    import { createRequire } from "node:module";
    const require = createRequire(import.meta.url);
    for (const [entry, name] of Object.entries(${JSON.stringify(entries)}))
      for (const module of [await import(entry), require(entry)])
        if (typeof module[name] !== "function") throw new Error(entry + " has no " + name);`,
  // Loggers in both formats, and the process ends by itself although the log levels are read every minute.
  "logs.mjs": `
    import "@metriquee/node/nestjs";
    import { Logger } from "@nestjs/common";
    import { pino } from "pino";
    import winston from "winston";
    console.log("from console");
    pino({ name: "p" }, pino.destination({ dest: 1, sync: true })).warn({ orderId: 7 }, "from pino");
    const logger = winston.createLogger({ transports: [new winston.transports.Console()] });
    logger.error("from winston", { orderId: 7 });
    new Logger("N").log("from nest");`,
  "logs.cjs": `
    require("@metriquee/node/nestjs");
    const { Logger } = require("@nestjs/common");
    const { pino } = require("pino");
    const winston = require("winston");
    console.log("from console");
    pino({ name: "p" }, pino.destination({ dest: 1, sync: true })).warn({ orderId: 7 }, "from pino");
    const logger = winston.createLogger({ transports: [new winston.transports.Console()] });
    logger.error("from winston", { orderId: 7 });
    new Logger("N").log("from nest");`,
  "throw.mjs": `setTimeout(() => { throw new TypeError("fatal"); }, 20);`,
  "reject.mjs": `setTimeout(() => { Promise.reject(new TypeError("fatal")); }, 20);`,
  "exit.mjs": `
    import { trace } from "@opentelemetry/api";
    import { captureException } from "@metriquee/node";
    trace.getTracer("app").startSpan("last").end();
    captureException(new TypeError("fatal"));
    process.exit(3);`,
  "signal.mjs": `
    import { trace } from "@opentelemetry/api";
    import { captureException } from "@metriquee/node";
    trace.getTracer("app").startSpan("last").end();
    captureException(new TypeError("fatal"));
    setInterval(() => {}, 1000);
    process.kill(process.pid, "SIGTERM");`,
  "own-handler.mjs": `
    import { captureException } from "@metriquee/node";
    process.on("SIGTERM", () => { captureException(new TypeError("fatal")); process.exit(5); });
    setInterval(() => {}, 1000);
    process.kill(process.pid, "SIGTERM");`,
};

/** Runs an app against a server of its own in the place of the platform. */
async function app(args, env = {}, cwd = ".") {
  const batches = [];
  const spans = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const received = Buffer.concat(chunks);
    const body = req.headers["content-encoding"] === "gzip" ? gunzipSync(received) : received;
    if (req.url === "/api/logs") batches.push(JSON.parse(body));
    if (req.url === "/v1/traces" && req.headers["x-api-key"] === "key") spans.push(...decodeSpans(body));
    res.writeHead(req.url === "/api/logs" ? 202 : 200).end("{}");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const child = spawn(process.execPath, args, {
    cwd: join(directory, cwd),
    env: { ...process.env, CONNECTION: `http://key@127.0.0.1:${server.address().port}`, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  let stderr = "";
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const started = Date.now();
  const [code, signal] = await once(child, "close");
  server.closeAllConnections();
  server.close();
  return {
    code,
    signal,
    stdout,
    stderr,
    ms: Date.now() - started,
    release: batches[0]?.release,
    http: batches.flatMap((batch) => batch.httpEvents),
    exceptions: batches.flatMap((batch) => batch.exceptionEvents),
    metrics: batches.flatMap((batch) => batch.metricsEvents),
    health: batches.flatMap((batch) => batch.healthEvents),
    logs: batches.flatMap((batch) => batch.logEvents),
    spans,
  };
}

const servesOnce = (copy) => (result) => {
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.release, "3.2.1");
  assert.deepEqual(
    result.http.map((e) => [e.path, e.tags]),
    [["/hello", { copy }]],
  );
  assert.deepEqual(
    result.exceptions.map((e) => [e.message, e.path]),
    [["from the server", "/hello"]],
  );
  // The request from the app to itself: one span on each side, in one trace.
  const [server, client] = result.spans.toSorted((a, b) => a.kind - b.kind);
  assert.equal(result.spans.length, 2);
  assert.deepEqual([server.kind, client.kind], [2, 3]);
  assert.equal(server.parentSpanId, client.spanId);
  assert.equal(server.traceId, result.http[0].traceId);
  assert.ok(result.ms < 5000, `took ${result.ms} ms`);
};
const health = (result) => {
  assert.equal(result.code, 0, result.stderr);
  // One or two of each: a slow start leaves time for the second.
  assert.ok(result.health.length > 0 && result.metrics.length > 0);
  for (const { category, status, entries } of result.health)
    assert.deepEqual([category, status, Object.keys(entries)], ["custom", "Healthy", ["check"]]);
  // After a start slower than the interval, the first sample has no event loop delay yet.
  assert.ok(result.metrics.some((e) => e.eventLoopDelayMs >= 0));
};
const logs = (result) => {
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(
    result.logs.map((e) => [e.level, e.category, e.message, e.properties]),
    [
      ["Information", "console", "from console", null],
      ["Warning", "p", "from pino", { orderId: "7" }],
      ["Error", "winston", "from winston", { orderId: "7" }],
      ["Information", "N", "from nest", null],
    ],
  );
  assert.ok(result.ms < 5000, `took ${result.ms} ms`);
};
const fatal = (check) => (result) => {
  assert.deepEqual(
    result.exceptions.map((e) => [e.type, e.message]),
    [["TypeError", "fatal"]],
    result.stderr,
  );
  check(result);
};
const ended = (result, how, expected) => {
  assert.equal(result[how], expected);
  assert.deepEqual(
    result.spans.map((s) => s.name),
    ["last"],
  );
};
// The app in tests/package/next, built and served by Next.js.
const nextjs = (result) => {
  assert.equal(result.code, 0, result.stdout + result.stderr);
  assert.equal(result.release, "1.2.3");
  const orders = "/api/orders/{id}";
  assert.deepEqual(
    result.http.map((e) => [e.path, e.statusCode, e.route, e.tags]),
    [
      ["/", 200, "/", null],
      ["/api/orders/5", 200, orders, { order: "5" }],
      ["/api/orders/handled", 200, orders, { order: "handled" }],
      ["/api/orders/bad", 500, orders, { order: "bad" }],
      ["/api/edge/1", 200, "/api/edge/{id}", null],
      ["/shop/a/b", 200, "/shop/{*path}", null],
      ["/shop/none", 404, "/shop/{*path}", null],
      ["/shop/bad", 500, "/shop/{*path}", null],
      ["/old/bad", 500, "/old/{id}", null],
      ["/api/old/3", 200, "/api/old/{id}", null],
      ["/api/old/bad", 500, "/api/old/{id}", null],
      ["/nowhere", 404, null, null],
    ],
  );
  assert.deepEqual(
    result.exceptions.map((e) => [e.message, e.route, e.handled, traceOf(result, e.path) === e.traceId]),
    [
      ["handled", orders, true, true],
      ["route failed", orders, false, true],
      ["component failed", "/shop/{*path}", false, true],
      ["page failed", "/old/{id}", false, true],
      ["api failed", "/api/old/{id}", false, true],
    ],
  );
  // Our span is the root of each request, and those Next.js makes are inside it.
  const roots = result.spans.filter((s) => s.kind === 2 && !s.parentSpanId);
  assert.deepEqual(
    roots.map((s) => [s.attributes["url.path"], s.name, s.traceId]),
    result.http.map((e) => [e.path, e.route ? `GET ${e.route}` : "GET", e.traceId]),
  );
  const trace = traceOf(result, "/api/orders/5");
  const names = result.spans.filter((s) => s.traceId === trace).map((s) => s.name);
  assert.ok(names.includes("executing api route (app) /api/orders/[id]"), names.join());
};
const traceOf = (result, path) => result.http.find((e) => e.path === path)?.traceId;
const windows = process.platform === "win32";

const checks = [
  ["Next.js", ["run.mjs"], nextjs, {}, "next"],
  ["ESM", ["--import", "./instrument.mjs", "server.mjs"], servesOnce("esm")],
  ["CommonJS", ["--require", "./instrument.cjs", "server.cjs"], servesOnce("cjs")],
  ["ESM instrument, CommonJS app", ["--import", "./instrument.mjs", "server.cjs"], servesOnce("cjs")],
  ["CommonJS instrument, ESM app", ["--require", "./instrument.cjs", "server.mjs"], servesOnce("esm")],
  ["logs, ESM", ["--import", "./instrument.mjs", "logs.mjs"], logs],
  ["logs, CommonJS", ["--require", "./instrument.cjs", "logs.cjs"], logs],
  ["logs, ESM instrument, CommonJS app", ["--import", "./instrument.mjs", "logs.cjs"], logs],
  ["logs, CommonJS instrument, ESM app", ["--require", "./instrument.cjs", "logs.mjs"], logs],
  ["metrics and health, CommonJS", ["--require", "./every-second.cjs", "health.cjs"], health],
  ["metrics and health, mixed", ["--require", "./every-second.cjs", "health.mjs"], health],
  ["entry points", ["entries.mjs"], (r) => assert.equal(r.code, 0, r.stderr)],
  [
    "uncaught error",
    ["--import", "./instrument.mjs", "throw.mjs"],
    fatal((r) => {
      assert.equal(r.code, 1);
      assert.equal(r.exceptions[0].handled, false);
      assert.match(r.stderr, /TypeError: fatal/);
    }),
  ],
  [
    "unhandled rejection",
    ["--import", "./instrument.mjs", "reject.mjs"],
    fatal((r) => assert.equal(r.code, 1)),
  ],
  ["process.exit", ["--import", "./instrument.mjs", "exit.mjs"], fatal((r) => ended(r, "code", 3))],
  [
    "instrument from NODE_OPTIONS",
    ["exit.mjs"],
    fatal((r) => assert.equal(r.code, 3)),
    { NODE_OPTIONS: "--import ./instrument.mjs" },
  ],
  // Windows has no signals: process.kill ends the process at once.
  ...(windows
    ? []
    : [
        [
          "SIGTERM",
          ["--import", "./instrument.mjs", "signal.mjs"],
          fatal((r) => ended(r, "signal", "SIGTERM")),
        ],
        [
          "SIGTERM the app handles",
          ["--import", "./instrument.mjs", "own-handler.mjs"],
          fatal((r) => assert.equal(r.code, 5)),
        ],
      ]),
  [
    "unreachable platform",
    ["--import", "./instrument.mjs", "exit.mjs"],
    (r) => {
      assert.equal(r.code, 3);
      assert.ok(r.ms < 5000, `took ${r.ms} ms`);
    },
    { CONNECTION: "http://key@127.0.0.1:1" },
  ],
];

try {
  const [{ filename }] = JSON.parse(run("npm pack --json --ignore-scripts"));
  const tarball = resolve(filename);
  for (const [name, content] of Object.entries(files)) writeFileSync(join(directory, name), content);
  cpSync("tests/package/next", join(directory, "next"), { recursive: true });
  try {
    run(`npm install --no-audit --no-fund --silent "${tarball}" ${frameworks}`, directory);
  } finally {
    rmSync(tarball);
  }
  const tsc = resolve("node_modules/typescript/bin/tsc");
  // Independent processes, each with its own server.
  const flags = ["--noEmit", "--strict", "--module", "nodenext", "--types", "node"];
  checks.push([
    "types",
    [tsc, ...flags, "types.mts", "types.cts"],
    (r) => assert.equal(r.code, 0, r.stdout + r.stderr),
  ]);
  const results = await Promise.allSettled(
    checks.map(async ([, args, check, env, cwd]) => check(await app(args, env, cwd))),
  );
  results.forEach(({ status, reason }, i) => {
    console.log(`${status === "fulfilled" ? "ok  " : "FAIL"} ${checks[i][0]}`);
    if (reason) console.error(reason.message);
  });
  if (results.some(({ status }) => status === "rejected")) process.exitCode = 1;
} finally {
  rmSync(directory, { recursive: true, force: true });
}
