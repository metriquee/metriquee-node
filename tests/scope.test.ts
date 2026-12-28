import type { IncomingMessage } from "node:http";
import { describe, expect, it } from "vitest";
import { limitUser, RequestScope } from "../src/scope.js";
import { fixtures, text, type LongText } from "./fixtures.js";

interface Input {
  tags?: [LongText, LongText | null][];
  tagCount?: number;
  user?: Record<string, LongText>;
}
interface Expected {
  tags?: Record<string, LongText> | null;
  tagCount?: number;
  user?: Record<string, LongText | null> | null;
}

const texts = (values: Record<string, LongText | null> | null | undefined) =>
  values && Object.fromEntries(Object.entries(values).map(([k, v]) => [k, v === null ? null : text(v)]));

describe("user and tags", () => {
  for (const { name, input, expected } of fixtures<Input, Expected>("user-and-tags"))
    it(name, () => {
      if (input.user) return expect(limitUser(texts(input.user))).toEqual(texts(expected.user));
      const scope = new RequestScope({} as IncomingMessage, "GET", "/");
      for (const [key, value] of input.tags ?? [])
        scope.setTag(text(key), value === null ? null : text(value));
      for (let i = 1; i <= (input.tagCount ?? 0); i++) scope.setTag(`t${i}`, "v");
      const tags = scope.tagsWith();
      if (expected.tagCount) expect(Object.keys(tags!)).toHaveLength(expected.tagCount);
      else expect(tags).toEqual(texts(expected.tags));
    });

  it("the tags of one error win over the ones of the request", () => {
    const scope = new RequestScope({} as IncomingMessage, "GET", "/");
    scope.setTag("a", "request");
    expect(scope.tagsWith({ a: "error", b: 2 })).toEqual({ a: "error", b: "2" });
    expect(scope.tagsWith()).toEqual({ a: "request" });
  });
});
