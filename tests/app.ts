import { once } from "node:events";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, vi } from "vitest";
import { close, init, type MetriqueeOptions } from "../src/index.js";
import { fakeIngest } from "./fake-ingest.js";

const PLATFORM = new Set(["/api/logs", "/api/logs/config", "/v1/traces"]);

/** Call it once in a test file: gives every test its own platform and closes everything after it. */
export function testApp() {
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

  return {
    get ingest() {
      return ingest;
    },
    /** What was written to stderr, by the SDK and the app. */
    get stderr() {
      return stderr;
    },
    start(options: MetriqueeOptions = {}) {
      init({ connectionString: ingest.connectionString, ...options });
    },
    async serve(handler: http.RequestListener): Promise<string> {
      const server = http.createServer(handler).listen(0, "127.0.0.1");
      servers.push(server);
      await once(server, "listening");
      return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    },
    /** Everything sent, after the SDK was closed. */
    async sent() {
      // The response can reach the client before the server emits `close`.
      await new Promise((resolve) => setTimeout(resolve, 50));
      await close();
      return {
        // The fake platform runs in this process, so the SDK also sees what it receives itself.
        http: ingest.batches
          .flatMap((batch) => batch.httpEvents)
          .filter((event) => !PLATFORM.has(event.path)),
        exceptions: ingest.batches.flatMap((batch) => batch.exceptionEvents),
        metrics: ingest.batches.flatMap((batch) => batch.metricsEvents),
        health: ingest.batches.flatMap((batch) => batch.healthEvents),
        logs: ingest.batches.flatMap((batch) => batch.logEvents),
        spans: ingest.spans.filter((span) => !PLATFORM.has(String(span.attributes["url.path"]))),
      };
    },
  };
}
