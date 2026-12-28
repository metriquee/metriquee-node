import { describe, expect, it } from "vitest";
import { parseConnectionString, type Connection } from "../src/connection.js";
import { fixtures } from "./fixtures.js";

describe("connection string", () => {
  for (const { name, input, expected } of fixtures<string, Connection | "disabled" | "invalid">(
    "connection-string",
  )) {
    it(name, () => {
      if (expected === "invalid") expect(() => parseConnectionString(input)).toThrow(/connection string/);
      else expect(parseConnectionString(input)).toEqual(expected === "disabled" ? null : expected);
    });
  }

  it("does not repeat the key in the error", () => {
    expect(() => parseConnectionString("mk_secret@host")).toThrow(
      expect.objectContaining({ message: expect.not.stringContaining("mk_secret") }),
    );
  });
});
