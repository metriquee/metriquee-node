import { Worker } from "node:worker_threads";
import type { Connection } from "./connection.js";
import { messageOf, type Diagnostics } from "./diagnostics.js";
import { SDK } from "./version.js";

const MAX_WAIT_MS = 2_000;

// Plain JavaScript in a string: a worker file would need a path of its own in every bundle.
const WORKER = `
const { workerData } = require("node:worker_threads");
const { signal, url, headers, batches } = workerData;
const done = () => { Atomics.store(signal, 0, 1); Atomics.notify(signal, 0); };
const send = (i) => {
  if (i === batches.length) return done();
  const request = require(url.startsWith("https:") ? "node:https" : "node:http").request(
    url,
    { method: "POST", headers: { ...headers, "content-length": batches[i].length } },
    (response) => { response.resume(); response.on("end", () => send(i + 1)); response.on("error", done); },
  );
  request.on("error", done);
  request.end(batches[i]);
};
send(0);
`;

/**
 * Sends the last batches while the process ends, when only synchronous code runs: a worker sends and this
 * thread waits for it, for a short time. This is how the error that ended the app is delivered.
 */
export function sendBeforeExit(connection: Connection, batches: Buffer[], log: Diagnostics): void {
  if (batches.length === 0) return;
  try {
    const signal = new Int32Array(new SharedArrayBuffer(4));
    const worker = new Worker(WORKER, {
      eval: true,
      // Without the flags and NODE_OPTIONS of the app: its `--import ./instrument.js` must not run again.
      execArgv: [],
      env: {},
      workerData: {
        signal,
        url: `${connection.baseUrl}/api/logs`,
        headers: {
          "content-type": "application/json",
          "x-api-key": connection.key,
          "user-agent": `${SDK.name}/${SDK.version}`,
        },
        batches,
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
