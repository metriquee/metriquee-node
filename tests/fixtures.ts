import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

/**
 * The test fixtures every Metriquee SDK shares: `spec/fixtures` of github.com/metriquee/metriquee. They
 * are read from a checkout next to this repository, or from METRIQUEE_SPEC.
 */
const directory = join(resolve(process.env.METRIQUEE_SPEC ?? "../metriquee/spec"), "fixtures");

export interface Case<I, E, O> {
  name: string;
  input: I;
  options?: O;
  expected: E;
}

export function fixtures<I, E, O = Record<string, never>>(file: string): Case<I, E, O>[] {
  const path = join(directory, `${file}.json`);
  if (!existsSync(path)) {
    throw new Error(
      `${path} not found. Clone https://github.com/metriquee/metriquee next to this repository, ` +
        "or set METRIQUEE_SPEC to its spec folder.",
    );
  }
  return (JSON.parse(readFileSync(path, "utf8")) as { cases: Case<I, E, O>[] }).cases;
}

/** `{ "repeat": [text, times], "suffix"? }` stands for a long text in the fixtures. */
export type LongText = string | { repeat: [string, number]; suffix?: string };

export function text(value: LongText): string {
  return typeof value === "string" ? value : value.repeat[0].repeat(value.repeat[1]) + (value.suffix ?? "");
}
