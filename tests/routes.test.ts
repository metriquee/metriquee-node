import { describe, expect, it } from "vitest";
import { normalizeBracketRoute, normalizeColonRoute } from "../src/routes.js";
import { fixtures } from "./fixtures.js";

const normalize = { colon: normalizeColonRoute, bracket: normalizeBracketRoute };

describe("routes", () => {
  // The brace syntax is the one of .NET.
  const cases = fixtures<{ syntax: "brace" | "colon" | "bracket"; route: string }, string | null>("routes");
  for (const { name, input, expected } of cases.filter((c) => c.input.syntax !== "brace"))
    it(name, () => expect(normalize[input.syntax as "colon" | "bracket"](input.route)).toBe(expected));

  it("an escaped character is itself", () =>
    expect(normalizeColonRoute("/v1\\:run/:id")).toBe("/v1:run/{id}"));
  it("a missing route", () => expect(normalizeColonRoute(undefined)).toBeNull());
});
