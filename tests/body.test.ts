import { describe, expect, it } from "vitest";
import {
  binaryMarker,
  BodyCollector,
  DEFAULT_CONTENT_TYPES,
  isCapturedType,
  processBody,
  READ_LIMIT_BYTES,
  type BodyRules,
} from "../src/body.js";
import { Masker } from "../src/masking.js";
import { fixtures } from "./fixtures.js";

const rules: BodyRules = {
  masker: new Masker(),
  contentTypes: DEFAULT_CONTENT_TYPES,
  maxBodyBytes: 32 * 1024,
};
const noCompression = () => Promise.reject(new Error("not compressed"));

describe("body", () => {
  interface Input {
    contentType: string;
    body?: string;
    bodyRepeat?: [string, number];
    totalBytes?: number;
  }
  interface Expected {
    text?: string | null;
    json?: unknown;
    contains?: string[];
    textRepeat?: [string, number];
    status: string | null;
  }
  for (const { name, input, options, expected } of fixtures<Input, Expected, { maxBodyBytes?: number }>(
    "body",
  ))
    it(name, () => {
      const body = input.body ?? input.bodyRepeat![0].repeat(input.bodyRepeat![1]);
      const result = processBody(body, input.totalBytes ?? Buffer.byteLength(body), input.contentType, {
        ...rules,
        ...options,
      });
      expect(result.status).toBe(expected.status);
      if (expected.text !== undefined) expect(result.text).toBe(expected.text);
      if (expected.json !== undefined) expect(JSON.parse(result.text!)).toEqual(expected.json);
      if (expected.textRepeat)
        expect(result.text).toBe(expected.textRepeat[0].repeat(expected.textRepeat[1]));
      for (const part of expected.contains ?? []) expect(result.text).toContain(part);
    });
});

describe("content types", () => {
  interface Input {
    contentType: string | null;
    size: number | null;
  }
  for (const { name, input, expected } of fixtures<Input, { captured: boolean; marker: string | null }>(
    "content-types",
  ))
    it(name, () => {
      const captured = isCapturedType(input.contentType, DEFAULT_CONTENT_TYPES);
      expect(captured).toBe(expected.captured);
      expect(captured ? null : binaryMarker(input.contentType, input.size)).toBe(expected.marker);
    });
});

describe("multipart", () => {
  interface Part {
    name: string;
    filename?: string;
    contentType?: string;
    size: number;
  }
  const type = "multipart/form-data; boundary=b0";
  const build = (parts: Part[]) =>
    Buffer.from(
      parts
        .map(
          (part) =>
            `--b0\r\nContent-Disposition: form-data; name="${part.name}"` +
            (part.filename ? `; filename="${part.filename}"` : "") +
            (part.contentType ? `\r\nContent-Type: ${part.contentType}` : "") +
            `\r\n\r\n${"x".repeat(part.size)}\r\n`,
        )
        .join("") + "--b0--\r\n",
    );
  const summary = async (body: Buffer, declared: boolean, chunk = 1000) => {
    const collector = new BodyCollector(type, declared ? body.length : null, rules);
    for (let at = 0; at < body.length; at += chunk) collector.add(body.subarray(at, at + chunk));
    return collector.finish(noCompression);
  };

  for (const { name, input, expected } of fixtures<
    { contentLength: boolean; parts: Part[] },
    { lines: string[]; status: string }
  >("multipart"))
    it(name, async () => {
      const body = build(input.parts);
      const lines = expected.lines.map((line) => line.replace("{total}", `${size(body.length)}`));
      expect(await summary(body, input.contentLength)).toEqual({
        text: lines.join("\n"),
        status: expected.status,
      });
    });

  it("stops at the read limit", async () => {
    const body = build([
      { name: "a", size: 0 },
      { name: "big", filename: "b.bin", size: 2 * READ_LIMIT_BYTES },
      { name: "never", size: 1 },
    ]);
    expect((await summary(body, false, 65536)).text).toBe(
      '[multipart/form-data]\nname="a" = ***\nname="big"; filename="b.bin"; content-type=unknown; size=over 1.1 MB\n' +
        "(further parts not read: over 1 MB)",
    );
  });

  it("says when the body is malformed", async () => {
    const body = Buffer.from('--b0\r\nContent-Disposition: form-data; name="password"\r\n\r\nhunter2');
    expect((await summary(body, false)).text).toBe("[multipart/form-data]\n(malformed multipart body)");
  });

  function size(bytes: number) {
    return bytes >= 1024 ? `${Math.round((bytes / 1024) * 10) / 10} KB` : `${bytes} B`;
  }
});

describe("body collector", () => {
  const collect = (contentType: string | null, declared: number | null, ...chunks: Buffer[]) => {
    const collector = new BodyCollector(contentType, declared, rules);
    chunks.forEach((chunk) => collector.add(chunk));
    return collector;
  };

  it("joins characters cut between chunks and drops a byte order mark", async () => {
    const bytes = Buffer.from('\ufeff{"token":"ə"}');
    const collector = collect("application/json", null, bytes.subarray(0, 14), bytes.subarray(14));
    expect(await collector.finish(noCompression)).toEqual({ text: '{"token":"***"}', status: "full" });
  });

  it("omits a body over the read limit with its real size", async () => {
    const half = Buffer.alloc(READ_LIMIT_BYTES, "x");
    const collector = collect("text/plain", null, half, half, half);
    expect(collector.total).toBe(3 * READ_LIMIT_BYTES);
    expect(await collector.finish(noCompression)).toEqual({
      text: "[body omitted: 3 MB]",
      status: "too_large",
    });
  });

  it("keeps nothing of a binary body or one without a type", async () => {
    expect(await collect("image/png", null, Buffer.alloc(2048)).finish(noCompression)).toEqual({
      text: "[binary: image/png, 2 KB]",
      status: "binary",
    });
    expect((await collect(null, null, Buffer.from("x")).finish(noCompression)).status).toBeNull();
  });
});
