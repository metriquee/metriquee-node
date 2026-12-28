import { createRequire } from "node:module";
import { Writable } from "node:stream";
import { ConsoleLogger, Logger } from "@nestjs/common";
import { pino } from "pino";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { captureException } from "../src/index.js";
import "../src/nestjs.js";
import { testApp } from "./app.js";

const app = testApp();
// Loaded before `init` in the first test and long after it in the others.
const winston = createRequire(import.meta.url)("winston") as typeof import("winston");

const nowhere = () => new Writable({ write: (_chunk, _encoding, done) => done() });

beforeEach(() => {
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
});

/** The platform allows everything; waits until the SDK knows. */
async function startWith(level: string, category = "") {
  app.ingest.state.logConfig = { etag: '"1"', body: { version: "1", logLevels: [{ category, level }] } };
  app.start();
  await vi.waitFor(() => expect(app.ingest.requests.some((r) => r.url === "/api/logs/config")).toBe(true));
  await new Promise((resolve) => setTimeout(resolve, 50));
}

describe("console", () => {
  it("sends what is written, by level", async () => {
    await startWith("Trace");
    console.log("order %d placed", 42, { password: "hunter2", total: 5 });
    console.debug("details");
    console.warn("\x1b[33mslow\x1b[0m");
    console.error("failed", new TypeError("no total"));
    console.trace("here");
    const { logs } = await app.sent();
    expect(logs.map(({ level, category, message }) => [level, category, message])).toEqual([
      ["Information", "console", "order 42 placed { password: '***', total: 5 }"],
      ["Debug", "console", "details"],
      ["Warning", "console", "slow"],
      ["Error", "console", "failed TypeError: no total"],
      ["Trace", "console", "here"],
    ]);
    expect(logs[3]).toMatchObject({ exceptionType: "TypeError" });
    expect(logs[3]!.exception).toMatch(/^TypeError: no total\n\s+at /);
    expect(logs[0]).toMatchObject({ exception: null, traceId: null, spanId: null });
  });

  it("follows the levels of the dashboard", async () => {
    await startWith("Error", "console");
    console.log("no");
    console.error("yes");
    expect((await app.sent()).logs.map((log) => log.message)).toEqual(["yes"]);
  });

  it("does not send the lines of the SDK, nor anything when it is off", async () => {
    app.start({ debug: true, logs: { enabled: false } });
    console.log("no");
    captureException(new Error("x"));
    const { logs, exceptions } = await app.sent();
    expect(logs).toEqual([]);
    expect(exceptions).toHaveLength(1);
    expect(app.ingest.requests.some((r) => r.url === "/api/logs/config")).toBe(false);
  });

  it("carries the trace id of the request", async () => {
    app.start();
    const url = await app.serve((_req, res) => {
      console.log("inside");
      res.end();
    });
    await fetch(url);
    const { logs, http } = await app.sent();
    expect(logs[0]!.traceId).toBe(http[0]!.traceId);
  });

  it("survives objects that log or throw while they are written", async () => {
    app.start();
    const noisy = {
      [Symbol.for("nodejs.util.inspect.custom")]() {
        console.log("from inside");
        return "noisy";
      },
    };
    console.log(noisy);
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    expect(() => console.log("%s", "x", proxy)).not.toThrow();
    console.log("still here");
    const messages = (await app.sent()).logs.map((log) => log.message);
    expect(messages[0]).toBe("noisy");
    expect(messages.at(-1)).toBe("still here");
  });
});

describe("pino", () => {
  it("sends entries as pino wrote them", async () => {
    await startWith("Trace");
    const logger = pino({ name: "orders", level: "trace", redact: ["card.holder"] }, nowhere());
    const child = logger.child({ orderId: 42 }).child({ step: "pay" });
    child.info({ card: { holder: "Jane", token: "t0ken-value" } }, "paid by %s", "card");
    child.error(new RangeError("too much"));
    logger.trace("tiny");
    logger.fatal("gone");
    const { logs } = await app.sent();
    expect(logs.map(({ level, category, message }) => [level, category, message])).toEqual([
      ["Information", "orders", "paid by card"],
      ["Error", "orders", "too much"],
      ["Trace", "orders", "tiny"],
      ["Critical", "orders", "gone"],
    ]);
    expect(logs[0]!.properties).toEqual({
      orderId: "42",
      step: "pay",
      card: '{"holder":"[Redacted]","token":"***"}',
    });
    expect(logs[1]).toMatchObject({
      exceptionType: "RangeError",
      properties: { orderId: "42", step: "pay" },
    });
    expect(logs[1]!.exception).toMatch(/^RangeError: too much\n\s+at /);
  });

  it("knows other keys, and leaves out what pino or the dashboard does not log", async () => {
    app.start();
    const logger = pino({ messageKey: "message", errorKey: "error", level: "debug" }, nowhere());
    logger.debug("not by the dashboard");
    logger
      .child({})
      .child({})
      .warn({ error: new Error("x") }, "careful");
    logger.level = "error";
    logger.info("not by pino");
    const { logs } = await app.sent();
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({
      category: "pino",
      message: "careful",
      properties: null,
      exceptionType: "Error",
    });
  });
});

describe("winston", () => {
  const create = (options: object = {}, transport: object = {}) =>
    winston.createLogger({
      level: "silly",
      transports: [new winston.transports.Stream({ stream: nowhere(), ...transport })],
      ...options,
    });

  it("sends entries with the formats of the logger applied", async () => {
    await startWith("Trace");
    const { combine, colorize, errors, json, splat } = winston.format;
    const hide = winston.format((info) => (info.message === "drop" ? false : { ...info, holder: "hidden" }));
    const logger = create({
      defaultMeta: { service: "shop" },
      format: combine(errors({ stack: true }), splat(), hide(), colorize(), json()),
    });
    logger.child({ orderId: 42 }).info("paid by %s", "card", { holder: "Jane", token: "t0ken-value" });
    logger.error(new RangeError("too much"));
    logger.silly("tiny");
    logger.info("drop");
    const { logs } = await app.sent();
    expect(logs.map(({ level, category, message }) => [level, category, message])).toEqual([
      ["Information", "shop", "paid by card"],
      ["Error", "shop", "too much"],
      ["Trace", "shop", "tiny"],
    ]);
    expect(logs[0]!.properties).toEqual({ orderId: "42", service: "shop", holder: "hidden", token: "***" });
    expect(logs[1]).toMatchObject({ exceptionType: "RangeError" });
    expect(logs[1]!.exception).toMatch(/^RangeError: too much\n\s+at /);
  });

  it("leaves out what no transport logs", async () => {
    await startWith("Trace");
    const logger = create({ level: "info" });
    logger.debug("no");
    logger.warn("yes");
    logger.silent = true;
    logger.warn("silent");
    expect((await app.sent()).logs.map((log) => log.message)).toEqual(["yes"]);
  });

  it("is not collected twice when it writes to the console", async () => {
    app.start();
    const logger = create({ transports: [new winston.transports.Console({ forceConsole: true })] });
    logger.info("once");
    expect((await app.sent()).logs.map(({ category, message }) => [category, message])).toEqual([
      ["winston", "once"],
    ]);
  });

  it("keeps the request of an entry that waits in the stream", async () => {
    app.start();
    const slow = new Writable({
      objectMode: true,
      highWaterMark: 1,
      write: (_c, _e, done) => setTimeout(done, 1),
    });
    const logger = create({ transports: [new winston.transports.Stream({ stream: slow })] });
    const url = await app.serve((_req, res) => {
      for (let i = 0; i < 60; i++) logger.info("inside");
      res.end();
    });
    await fetch(url);
    await new Promise((resolve) => setTimeout(resolve, 200));
    const { logs, http } = await app.sent();
    expect(logs).toHaveLength(60);
    expect(new Set(logs.map((log) => log.traceId))).toEqual(new Set([http[0]!.traceId]));
  });
});

describe("the logger of NestJS", () => {
  it.each([{}, { json: true }, { forceConsole: true }])("sends its entries once with %o", async (options) => {
    await startWith("Trace");
    const logger = new ConsoleLogger("Orders", options);
    let built = 0;
    logger.log(() => `placed ${++built}`);
    logger.log({ password: "hunter2" });
    logger.error("failed", new Error("boom").stack);
    logger.verbose("tiny");
    logger.setLogLevels(["error"]);
    logger.log("no");
    const { logs } = await app.sent();
    expect(logs.map(({ level, category, message }) => [level, category, message])).toEqual([
      ["Information", "Orders", "placed 1"],
      ["Information", "Orders", "{ password: '***' }"],
      ["Error", "Orders", "failed"],
      ["Trace", "Orders", "tiny"],
    ]);
    expect(logs[2]).toMatchObject({ exceptionType: "Error" });
    expect(logs[2]!.exception).toMatch(/^Error: boom\n\s+at /);
    expect(built).toBe(1);
  });

  it("sends an error next to its message as one entry", async () => {
    app.start();
    new Logger("Pay").error("failed", new TypeError("boom"));
    const { logs } = await app.sent();
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({ category: "Pay", message: "failed", exceptionType: "TypeError" });
  });
});
