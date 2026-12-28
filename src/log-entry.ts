import { randomUUID } from "node:crypto";
import { inspect } from "node:util";
import type { InnerException, LogEvent, LogLevel } from "./events.js";
import { describeError, errorMessage, errorType, isErrorLike, type StackRules } from "./exceptions.js";
import { MASK, type Masker } from "./masking.js";

const MAX_MESSAGE_LENGTH = 8_192;
const MAX_EXCEPTION_LENGTH = 32_768;
const MAX_PROPERTIES = 40;
const MAX_PROPERTY_LENGTH = 1_024;
const MAX_ITEMS = 20;
/** Deeper objects are named only, as `console.log` does. */
const MAX_DEPTH = 3;
const MAX_KEYS = 100;
/** A shorter secret, such as `1`, would also be found where it is not the secret. */
const MIN_SECRET_LENGTH = 4;
const CUT = "… [cut]";

export interface LogInput {
  level: LogLevel;
  category: string;
  message: string;
  /** The text before the values were put in, when the logger still knows it. */
  template?: string | undefined;
  properties?: Record<string, unknown> | undefined;
  error?: unknown;
  /** The error as text, where the logger only has that. */
  stack?: { text: string; type?: string | undefined } | undefined;
}

export function buildLogEvent(
  { level, category, message, template, properties, error, stack }: LogInput,
  masker: Masker,
  rules: StackRules,
  span: { traceId: string | null; spanId: string | null },
): LogEvent {
  let text = message;
  const texts: [string, string][] = [];
  for (const [name, value] of Object.entries(properties ?? {})) {
    if (!name || value === undefined) continue;
    const sensitive = masker.isSensitive(name);
    if (sensitive) text = maskSecret(text, value);
    if (texts.length < MAX_PROPERTIES)
      texts.push([name, sensitive ? MASK : cut(propertyText(value, masker), MAX_PROPERTY_LENGTH)]);
  }

  const failure = error === undefined || error === null ? undefined : errorText(error, rules);
  return {
    id: randomUUID(),
    timestamp: new Date().toISOString(),
    level,
    category,
    message: cut(text, MAX_MESSAGE_LENGTH),
    messageTemplate: template === undefined ? null : cut(template, MAX_MESSAGE_LENGTH),
    properties: texts.length > 0 ? Object.fromEntries(texts) : null,
    exceptionType:
      failure !== undefined ? errorType(error) : stack ? (stack.type ?? typeInStack(stack.text)) : null,
    exception: cut(failure ?? (stack ? limitLines(stack.text, rules) : ""), MAX_EXCEPTION_LENGTH) || null,
    ...span,
  };
}

/** What `console.log` would write, without the values of sensitive names and the stacks of errors. */
export function maskedCopy(value: unknown, masker: Masker, depth = 0): unknown {
  if (typeof value !== "object" || value === null) return value;
  if (isErrorLike(value)) return new Plain(`${errorType(value)}: ${errorMessage(value)}`);
  if (Array.isArray(value)) {
    if (depth >= MAX_DEPTH) return new Plain("[Array]");
    const items = value.slice(0, MAX_KEYS).map((item) => maskedCopy(item, masker, depth + 1));
    if (value.length > MAX_KEYS) items.push(new Plain(`... ${value.length - MAX_KEYS} more items`));
    return items;
  }
  if (value instanceof Map) {
    if (depth >= MAX_DEPTH) return new Plain("[Map]");
    return new Map(
      [...value]
        .slice(0, MAX_KEYS)
        .map(([key, item]) => [
          key,
          typeof key === "string" && masker.isSensitive(key) ? MASK : maskedCopy(item, masker, depth + 1),
        ]),
    );
  }
  // Dates, buffers and the like have no names to look at.
  if (!isRecord(value)) return value;
  if (depth >= MAX_DEPTH) return new Plain("[Object]");
  const copy: Record<string, unknown> = {};
  for (const key of Object.keys(value).slice(0, MAX_KEYS)) {
    // A getter can do anything, so it is not run.
    const property = Object.getOwnPropertyDescriptor(value, key);
    const item = property && "value" in property ? property.value : new Plain("[Getter]");
    // Not by assignment: `__proto__` is a possible name.
    Object.defineProperty(copy, key, {
      value: masker.isSensitive(key) ? MASK : maskedCopy(item, masker, depth + 1),
      enumerable: true,
    });
  }
  return copy;
}

/** A text that is shown without quotes, also inside an object. */
class Plain {
  constructor(private readonly text: string) {}

  [inspect.custom](): string {
    return this.text;
  }

  toString(): string {
    return this.text;
  }

  toJSON(): string {
    return this.text;
  }
}

function isRecord(value: object): boolean {
  if (inspect.custom in value && !(value instanceof Plain)) return false;
  return Object.prototype.toString.call(value) === "[object Object]" && !(value instanceof Plain);
}

function propertyText(value: unknown, masker: Masker): string {
  if (typeof value === "string") return value;
  if (value === null) return "null";
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? "Invalid Date" : value.toISOString();
  if (typeof value !== "object") return String(value);
  if (Array.isArray(value) && value.every((item) => typeof item !== "object" || item === null))
    return value.slice(0, MAX_ITEMS).map(String).join(", ");
  const copy = maskedCopy(value, masker);
  try {
    return copy instanceof Plain ? copy.toString() : (JSON.stringify(copy) ?? "");
  } catch {
    // Such as a BigInt.
    return inspect(copy, { breakLength: Infinity });
  }
}

function maskSecret(message: string, value: unknown): string {
  if (typeof value !== "string" && typeof value !== "number") return message;
  const secret = String(value);
  return secret.length < MIN_SECRET_LENGTH ? message : message.replaceAll(secret, MASK);
}

function limitLines(stack: string, { includeStackTrace, maxStackTraceLines }: StackRules): string {
  const lines = stack.split("\n");
  if (!includeStackTrace) return lines.filter((line) => !/^\s+at /.test(line)).join("\n");
  if (maxStackTraceLines <= 0 || lines.length <= maxStackTraceLines) return stack;
  const rest = lines.length - maxStackTraceLines;
  return `${lines.slice(0, maxStackTraceLines).join("\n")}\n... truncated (${rest} more lines)`;
}

/** The error and its causes, as Node prints them. */
function errorText(error: unknown, rules: StackRules): string {
  const lines: string[] = [];
  let current: InnerException | null = describeError(error, rules);
  for (; current; current = current.innerException) {
    const cause = lines.length > 0 ? "[cause]: " : "";
    lines.push(cause + [current.type, current.message].filter(Boolean).join(": "));
    if (current.stackTrace) lines.push(current.stackTrace);
  }
  return lines.join("\n");
}

function typeInStack(stack: string): string | null {
  return /^(?:Uncaught )?([\w$.]*(?:Error|Exception))\b/.exec(stack)?.[1] ?? null;
}

function cut(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  // Half of a surrogate pair is not valid text.
  const end = /[\uD800-\uDBFF]/.test(text[maxLength - 1]!) ? maxLength - 1 : maxLength;
  return text.slice(0, end) + CUT;
}
