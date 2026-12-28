import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseConnectionString } from "../src/connection.js";
import { IngestClient } from "../src/transport.js";
import { fakeIngest } from "./fake-ingest.js";

describe("ingest client", () => {
  let ingest: Awaited<ReturnType<typeof fakeIngest>>;
  const clients: IngestClient[] = [];
  const never = new AbortController().signal;

  beforeEach(async () => void (ingest = await fakeIngest()));
  afterEach(async () => {
    clients.splice(0).forEach((client) => client.close());
    await ingest.close();
  });

  function client(path = "", timeoutMs = 10_000, compress = true) {
    const created = new IngestClient(
      parseConnectionString(ingest.connectionString + path)!,
      timeoutMs,
      compress,
    );
    clients.push(created);
    return created;
  }

  it("sends gzip JSON with the key", async () => {
    const response = await client().sendBatch(Buffer.from('{"a":"ə"}'), never);
    expect(response.status).toBe(202);
    const [request] = ingest.requests;
    expect(request).toMatchObject({
      method: "POST",
      url: "/api/logs",
      headers: {
        "x-api-key": "test-key",
        "content-type": "application/json",
        "content-encoding": "gzip",
      },
    });
    expect(request!.body.toString()).toBe('{"a":"ə"}');
  });

  it("can send without compression, below a path", async () => {
    await client("/ingest/", 10_000, false).sendBatch(Buffer.from("{}"), never);
    expect(ingest.requests[0]!.url).toBe("/ingest/api/logs");
    expect(ingest.requests[0]!.headers["content-encoding"]).toBeUndefined();
  });

  it("gives up after the timeout", async () => {
    ingest.state.delayMs = 1000;
    await expect(client("", 50).sendBatch(Buffer.from("{}"), never)).rejects.toThrow("timeout");
  });

  it("rejects when nothing listens", async () => {
    const nowhere = new IngestClient(parseConnectionString("http://k@127.0.0.1:1")!, 1000, true);
    await expect(nowhere.sendBatch(Buffer.from("{}"), never)).rejects.toThrow(/ECONNREFUSED/);
  });

  it("reads the log configuration with its ETag", async () => {
    const first = await client().getLogConfig(undefined, never);
    expect(first).toMatchObject({ status: 200, etag: '"0"' });
    expect(JSON.parse(first.body!)).toEqual({ version: "0", logLevels: [] });
    expect((await client().getLogConfig('"0"', never)).status).toBe(304);
  });
});
