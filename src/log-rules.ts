import type { LogLevel } from "./events.js";

export interface LogRule {
  category: string;
  level: LogLevel | "None";
}

const LEVELS = ["Trace", "Debug", "Information", "Warning", "Error", "Critical", "None"] as const;
const DEFAULT_LEVEL = LEVELS.indexOf("Information");
const MAX_CACHED = 2_000;

/** The same defaults as in the other SDKs; the platform sends its own list as soon as it is reached. */
export const DEFAULT_LOG_RULES: readonly LogRule[] = [
  { category: "", level: "Information" },
  { category: "Microsoft", level: "Warning" },
  { category: "System", level: "Warning" },
];

/** Which log entries are sent: in a category separated by dots, the longest matching prefix decides. */
export class LogRules {
  private readonly rules: [prefix: string, level: number][];
  private readonly lowest: number;
  private readonly known = new Map<string, number>();

  /** `rules` is what the platform sent, so nothing about its shape is certain. */
  constructor(rules: readonly unknown[]) {
    const byPrefix = new Map<string, number>();
    for (const rule of rules) {
      const { category, level } = (rule ?? {}) as { category?: unknown; level?: unknown };
      const index = LEVELS.findIndex((name) => name.toLowerCase() === String(level).trim().toLowerCase());
      if (index < 0) continue;
      const prefix = String(category ?? "")
        .trim()
        .replace(/\*+$/, "")
        .replace(/\.+$/, "");
      byPrefix.set(prefix, index);
    }
    this.rules = [...byPrefix].sort(([a], [b]) => b.length - a.length);
    this.lowest = Math.min(byPrefix.has("") ? LEVELS.length : DEFAULT_LEVEL, ...byPrefix.values());
  }

  /** Without a category: whether there is any that is sent at this level. */
  allows(level: LogLevel, category?: string): boolean {
    return LEVELS.indexOf(level) >= (category === undefined ? this.lowest : this.minimum(category));
  }

  private minimum(category: string): number {
    let level = this.known.get(category);
    if (level === undefined) {
      const rule = this.rules.find(
        ([prefix]) => prefix === "" || category === prefix || category.startsWith(`${prefix}.`),
      );
      level = rule?.[1] ?? DEFAULT_LEVEL;
      if (this.known.size < MAX_CACHED) this.known.set(category, level);
    }
    return level;
  }
}
