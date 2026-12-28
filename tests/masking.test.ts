import { describe, expect, it } from "vitest";
import { Masker } from "../src/masking.js";
import { fixtures } from "./fixtures.js";

const masker = new Masker();

describe("sensitive names", () => {
  for (const { name, input, options, expected } of fixtures<string, boolean, { maskedFields: string[] }>(
    "sensitive-names",
  ))
    it(name, () => {
      expect((options ? new Masker(options.maskedFields) : masker).isSensitive(input)).toBe(expected);
    });
});

describe("query and form", () => {
  for (const { name, input, expected } of fixtures<{ url?: string; form?: string }, string>("query-masking"))
    it(name, () => {
      expect(input.url === undefined ? masker.maskPairs(input.form!) : masker.maskQuery(input.url)).toBe(
        expected,
      );
    });
});

describe("headers", () => {
  type Headers = Record<string, string[]>;
  for (const { name, input, expected } of fixtures<Headers, Headers>("headers"))
    it(name, () => {
      expect(masker.maskHeaders(input)).toEqual(expected);
    });
});

describe("json", () => {
  it("masks a name written with escapes, and every copy of a repeated name", () => {
    expect(
      masker.maskJson(String.raw`{"pass\u0077ord":"a","token":"b\"}","token" : [1,{"x":"]"}] ,"n":1}`),
    ).toBe(String.raw`{"pass\u0077ord":"***","token":"***","token" : "***" ,"n":1}`);
  });

  it("masks every kind of value", () => {
    const text = '{"pin":1,"otp":null,"cvv":true,"pwd":{},"ssn":[],"iban":-1.5e3}';
    const names = ["pin", "otp", "cvv", "pwd", "ssn", "iban"];
    expect(JSON.parse(masker.maskJson(text)!)).toEqual(Object.fromEntries(names.map((n) => [n, "***"])));
  });

  it("does not take a value for a name", () => {
    expect(masker.maskJson('["password","x",{"a":"token"}]')).toBe('["password","x",{"a":"token"}]');
  });

  it("handles a megabyte quickly", () => {
    const text = JSON.stringify(
      Array.from({ length: 12_000 }, (_, id) => ({ id, token: "t".repeat(40), q: '\\"' })),
    );
    const start = performance.now();
    const masked = JSON.parse(masker.maskJson(text)!) as { token: string }[];
    expect(performance.now() - start).toBeLessThan(1000);
    expect(masked.every((item) => item.token === "***")).toBe(true);
  });
});
