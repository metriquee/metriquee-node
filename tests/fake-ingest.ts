import { once } from "node:events";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { gunzipSync } from "node:zlib";
import type { ExceptionEvent, HealthEvent, HttpEvent, LogEvent, MetricsEvent } from "../src/events.js";
import { decodeSpans, type OtlpSpan } from "./otlp.mjs";

export interface ReceivedBatch {
  batchId: string;
  flushedAt: string;
  sdk: { name: string; version: string; language: string };
  environment: string;
  release: string;
  host: string;
  droppedEvents?: number;
  httpEvents: HttpEvent[];
  exceptionEvents: ExceptionEvent[];
  metricsEvents: MetricsEvent[];
  healthEvents: HealthEvent[];
  logEvents: LogEvent[];
}

export interface Received {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

/** A real HTTP server in the place of the platform. */
export async function fakeIngest() {
  const requests: Received[] = [];
  const state = {
    status: 202,
    tracesStatus: 200,
    delayMs: 0,
    logConfig: undefined as { etag: string; body: unknown } | undefined,
  };
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks);
    const body = req.headers["content-encoding"] === "gzip" ? gunzipSync(raw) : raw;
    requests.push({ method: req.method!, url: req.url!, headers: req.headers, body });
    if (state.delayMs) await new Promise((resolve) => setTimeout(resolve, state.delayMs));
    if (req.url === "/api/logs/config") {
      const config = state.logConfig ?? { etag: '"0"', body: { version: "0", logLevels: [] } };
      if (req.headers["if-none-match"] === config.etag) return res.writeHead(304).end();
      return res
        .writeHead(200, { etag: config.etag, "content-type": "application/json" })
        .end(JSON.stringify(config.body));
    }
    res.writeHead(req.url === "/v1/traces" ? state.tracesStatus : state.status).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;

  return {
    state,
    requests,
    connectionString: `http://test-key@127.0.0.1:${port}`,
    get batches(): ReceivedBatch[] {
      return requests
        .filter((r) => r.url === "/api/logs")
        .map((r) => JSON.parse(r.body.toString()) as ReceivedBatch);
    },
    get spans(): OtlpSpan[] {
      return requests.filter((r) => r.url === "/v1/traces").flatMap((r) => decodeSpans(r.body));
    },
    async close() {
      server.closeAllConnections();
      server.close();
      await once(server, "close");
    },
  };
}
