import { Worker } from "node:worker_threads";
import type { Connection } from "./connection.js";
import { messageOf, type Diagnostics } from "./diagnostics.js";
import { SDK } from "./version.js";

/** One request with the last events or spans. */
export interface LastRequest {
  path: string;
  type: string;
  body: Buffer;
}

const MAX_WAIT_MS = 2_000;

// Plain JavaScript in a string: a worker file would need a path of its own in every bundle.
const WORKER = `
const { workerData } = require("node:worker_threads");
const { signal, baseUrl, headers, requests } = workerData;
const done = () => { Atomics.store(signal, 0, 1); Atomics.notify(signal, 0); };
const send = (i) => {
  if (i === requests.length) return done();
  const { path, type, body } = requests[i];
  const request = require(baseUrl.startsWith("https:") ? "node:https" : "node:http").request(
    baseUrl + path,
    { method: "POST", headers: { ...headers, "content-type": type, "content-length": body.length } },
    (response) => { response.resume(); response.on("end", () => send(i + 1)); response.on("error", done); },
  );
  request.on("error", done);
  request.end(body);
};
send(0);
`;

/**
 * Sends the last requests while the process ends, when only synchronous code runs: a worker sends and this
 * thread waits for it, for a short time. This is how the error that ended the app is delivered.
 */
export function sendBeforeExit(connection: Connection, requests: LastRequest[], log: Diagnostics): void {
  if (requests.length === 0) return;
  try {
    const signal = new Int32Array(new SharedArrayBuffer(4));
    const worker = new Worker(WORKER, {
      eval: true,
      // Without the flags and NODE_OPTIONS of the app: its `--import ./instrument.js` must not run again.
      execArgv: [],
      env: {},
      workerData: {
        signal,
        baseUrl: connection.baseUrl,
        headers: {
          "x-api-key": connection.key,
          "user-agent": `${SDK.name}/${SDK.version}`,
        },
        requests,
      },
    });
    worker.on("error", () => {});
    worker.unref();
    if (Atomics.wait(signal, 0, 0, MAX_WAIT_MS) === "timed-out")
      log.warn("the last events could not be sent before the process ended");
  } catch (error) {
    log.warn(`the last events could not be sent: ${messageOf(error)}`);
  }
}
