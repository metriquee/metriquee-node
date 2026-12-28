import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { describeError } from "../src/exceptions.js";

const rules = { includeStackTrace: true, maxStackTraceLines: 100 };

describe("errors", () => {
  it("has the type, the message and only the frames of the stack", () => {
    const event = describeError(new TypeError("first line\n    at fake (not a frame)"), rules);
    expect(event).toMatchObject({ type: "TypeError", message: "first line\n    at fake (not a frame)" });
    expect(event.stackTrace).toMatch(/^\s+at /);
    expect(event.stackTrace).not.toContain("not a frame");
  });

  it("uses the class when the name was not set", () => {
    class PaymentError extends Error {}
    expect(describeError(new PaymentError("x"), rules).type).toBe("PaymentError");
  });

  it("follows the causes, and stops at a circle", () => {
    const root = new Error("root");
    const outer = new Error("outer", { cause: new RangeError("middle", { cause: root }) });
    root.cause = outer;
    const { innerException } = describeError(outer, rules);
    expect(innerException).toMatchObject({
      type: "RangeError",
      innerException: { message: "root", innerException: null },
    });
  });

  it("takes the first error of an AggregateError", () => {
    const error = new AggregateError([new TypeError("one"), new Error("two")], "all failed");
    expect(describeError(error, rules)).toMatchObject({
      type: "AggregateError",
      innerException: { message: "one" },
    });
  });

  it("cuts a long stack", () => {
    const error = new Error("x");
    error.stack = "Error: x\n" + Array.from({ length: 5 }, (_, i) => `    at f${i} (a.js:1:1)`).join("\r\n");
    expect(describeError(error, { ...rules, maxStackTraceLines: 2 }).stackTrace).toBe(
      "    at f0 (a.js:1:1)\n    at f1 (a.js:1:1)\n... truncated (3 more lines)",
    );
    expect(describeError(error, { ...rules, maxStackTraceLines: 0 }).stackTrace.split("\n")).toHaveLength(5);
  });

  it("leaves the stacks out when they are off", () => {
    const event = describeError(new Error("x", { cause: new Error("y") }), {
      ...rules,
      includeStackTrace: false,
    });
    expect(event).toMatchObject({ stackTrace: "", innerException: { stackTrace: null } });
  });

  it("takes an error of another realm", () => {
    expect(describeError(runInNewContext("new TypeError('there')"), rules)).toMatchObject({
      type: "TypeError",
      message: "there",
    });
  });

  it("takes anything that can be thrown, without the values of an object", () => {
    expect(describeError("oops", rules)).toMatchObject({ type: "string", message: "oops", stackTrace: "" });
    const event = describeError({ code: 1, password: "hunter2" }, rules);
    expect(event).toMatchObject({
      type: "object",
      message: "An object was thrown with the keys: code, password",
    });
  });
});
