import * as http from "node:http";
import * as https from "node:https";
import { promisify } from "node:util";
import { constants, gzip } from "node:zlib";
import { context } from "@opentelemetry/api";
import { suppressTracing } from "@opentelemetry/core";
import type { Connection } from "./connection.js";
import { SDK } from "./version.js";

export const BATCH_PATH = "/api/logs";

const gzipAsync = promisify(gzip);

export interface TransportResponse {
  status: number;
  /** The raw `Retry-After` header. */
  retryAfter?: string | undefined;
  etag?: string | undefined;
  body?: string | undefined;
}

/** Sends one serialised batch. Rejects on a network error, a timeout or an abort. */
export type Transport = (json: Buffer, signal: AbortSignal) => Promise<TransportResponse>;

export class TimeoutError extends Error {
  constructor() {
    super("timeout");
    this.name = "TimeoutError";
  }
}

/** The HTTP client of the SDK: its own connections, never traced, never through a patched `fetch`. */
export class IngestClient {
  private readonly agent: http.Agent;
  private readonly module: typeof http | typeof https;

  constructor(
    private readonly connection: Connection,
    private readonly timeoutMs: number,
    private readonly compress: boolean,
  ) {
    this.module = connection.baseUrl.startsWith("https:") ? https : http;
    this.agent = new this.module.Agent({ keepAlive: true, maxSockets: 2 });
  }

  readonly sendBatch: Transport = async (json, signal) => {
    // Telemetry compresses well (often 5-10x), so the fastest level is enough.
    const body = this.compress ? await gzipAsync(json, { level: constants.Z_BEST_SPEED }) : json;
    return this.request("POST", BATCH_PATH, signal, body, {
      "content-type": "application/json",
      ...(this.compress ? { "content-encoding": "gzip" } : {}),
    });
  };

  getLogConfig(etag: string | undefined, signal: AbortSignal): Promise<TransportResponse> {
    return this.request("GET", "/api/logs/config", signal, undefined, etag ? { "if-none-match": etag } : {});
  }

  close(): void {
    this.agent.destroy();
  }

  private request(
    method: string,
    path: string,
    signal: AbortSignal,
    body: Buffer | undefined,
    headers: http.OutgoingHttpHeaders,
  ): Promise<TransportResponse> {
    return context.with(
      suppressTracing(context.active()),
      () =>
        new Promise<TransportResponse>((resolve, reject) => {
          const request = this.module.request(
            this.connection.baseUrl + path,
            {
              method,
              agent: this.agent,
              signal,
              headers: {
                ...headers,
                "x-api-key": this.connection.key,
                "user-agent": `${SDK.name}/${SDK.version}`,
                ...(body ? { "content-length": body.length } : {}),
              },
            },
            (response) => {
              const chunks: Buffer[] = [];
              let size = 0;
              // Only the small log configuration is read; the rest is drained to free the connection.
              response.on("data", (chunk: Buffer) => {
                size += chunk.length;
                if (size <= 1024 * 1024) chunks.push(chunk);
              });
              response.on("error", fail);
              response.on("end", () => {
                clearTimeout(timer);
                resolve({
                  status: response.statusCode ?? 0,
                  retryAfter: response.headers["retry-after"],
                  etag: response.headers.etag,
                  body: Buffer.concat(chunks).toString("utf8"),
                });
              });
            },
          );
          const fail = (error: Error) => {
            clearTimeout(timer);
            reject(error);
          };
          // The whole exchange, not only silence on the socket.
          const timer = setTimeout(() => request.destroy(new TimeoutError()), this.timeoutMs);
          timer.unref();
          // Reading the log configuration is no reason to keep the process alive.
          if (!body) request.on("socket", (socket) => socket.unref());
          request.on("error", fail);
          request.end(body);
        }),
    );
  }
}
