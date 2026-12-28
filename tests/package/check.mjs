// Checks the package as an app gets it: packed, installed with npm into an empty project, loaded as ESM, as
// CommonJS and as both at once, and in processes that end in every way a process can end.
//
//   npm run build && node tests/package/check.mjs

import assert from "node:assert/strict";
import { execSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gunzipSync } from "node:zlib";

const directory = mkdtempSync(join(tmpdir(), "metriquee-package-"));
const run = (command, cwd) =>
  execSync(command, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });

const entries = {
  "@metriquee/node": "init",
  "@metriquee/node/express": "metriquee",
  "@metriquee/node/fastify": "metriquee",
};

const files = {
  "package.json": JSON.stringify({ name: "check", version: "3.2.1", private: true }),
  "instrument.mjs": `
    import { init } from "@metriquee/node";
    init({ connectionString: process.env.CONNECTION });`,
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
    import { createRequire } from "node:module";
    const require = createRequire(import.meta.url);
    for (const [entry, name] of Object.entries(${JSON.stringify(entries)}))
      for (const module of [await import(entry), require(entry)])
        if (typeof module[name] !== "function") throw new Error(entry + " has no " + name);`,
  "throw.mjs": `setTimeout(() => { throw new TypeError("fatal"); }, 20);`,
  "reject.mjs": `setTimeout(() => { Promise.reject(new TypeError("fatal")); }, 20);`,
  "exit.mjs": `
    import { captureException } from "@metriquee/node";
    captureException(new TypeError("fatal"));
    process.exit(3);`,
  "signal.mjs": `
    import { captureException } from "@metriquee/node";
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
async function app(args, env = {}) {
  const batches = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    if (req.url === "/api/logs")
      batches.push(JSON.parse(req.headers["content-encoding"] === "gzip" ? gunzipSync(body) : body));
    res.writeHead(req.url === "/api/logs" ? 202 : 200).end("{}");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const child = spawn(process.execPath, args, {
    cwd: directory,
    env: { ...process.env, CONNECTION: `http://key@127.0.0.1:${server.address().port}`, ...env },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const started = Date.now();
  const [code, signal] = await once(child, "close");
  server.closeAllConnections();
  server.close();
  return {
    code,
    signal,
    stderr,
    ms: Date.now() - started,
    release: batches[0]?.release,
    http: batches.flatMap((batch) => batch.httpEvents),
    exceptions: batches.flatMap((batch) => batch.exceptionEvents),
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
};
const fatal = (check) => (result) => {
  assert.deepEqual(
    result.exceptions.map((e) => [e.type, e.message]),
    [["TypeError", "fatal"]],
    result.stderr,
  );
  check(result);
};
const windows = process.platform === "win32";

const checks = [
  ["ESM", ["--import", "./instrument.mjs", "server.mjs"], servesOnce("esm")],
  ["CommonJS", ["--require", "./instrument.cjs", "server.cjs"], servesOnce("cjs")],
  ["ESM instrument, CommonJS app", ["--import", "./instrument.mjs", "server.cjs"], servesOnce("cjs")],
  ["CommonJS instrument, ESM app", ["--require", "./instrument.cjs", "server.mjs"], servesOnce("esm")],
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
  ["process.exit", ["--import", "./instrument.mjs", "exit.mjs"], fatal((r) => assert.equal(r.code, 3))],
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
          fatal((r) => assert.equal(r.signal, "SIGTERM")),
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
  try {
    run(`npm install --no-audit --no-fund --silent "${tarball}"`, directory);
  } finally {
    rmSync(tarball);
  }
  // Independent processes, each with its own server.
  const results = await Promise.allSettled(
    checks.map(async ([, args, check, env]) => check(await app(args, env))),
  );
  results.forEach(({ status, reason }, i) => {
    console.log(`${status === "fulfilled" ? "ok  " : "FAIL"} ${checks[i][0]}`);
    if (reason) console.error(reason.message);
  });
  if (results.some(({ status }) => status === "rejected")) process.exitCode = 1;
} finally {
  rmSync(directory, { recursive: true, force: true });
}
