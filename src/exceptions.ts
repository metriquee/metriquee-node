import { randomUUID } from "node:crypto";
import type { ExceptionEvent, InnerException } from "./events.js";

export interface StackRules {
  includeStackTrace: boolean;
  maxStackTraceLines: number;
}

const MAX_DEPTH = 10;

interface ErrorLike {
  name?: unknown;
  message?: unknown;
  stack?: unknown;
  cause?: unknown;
  errors?: unknown;
}

/** The fields of an exception event that come from the error itself. Anything can be thrown. */
export function describeError(
  error: unknown,
  rules: StackRules,
): Pick<ExceptionEvent, "id" | "timestamp" | "type" | "message" | "stackTrace" | "innerException"> {
  return {
    id: randomUUID(),
    timestamp: new Date().toISOString(),
    type: errorType(error),
    message: errorMessage(error),
    stackTrace: stackTrace(error, rules),
    innerException: inner(error, rules, [error]),
  };
}

/** The class of the error, as people search for it. */
export function errorType(error: unknown): string {
  if (!isErrorLike(error)) return error === null ? "null" : typeof error;
  try {
    // A subclass that does not set `name` still has the name of its parent.
    const name = typeof error.name === "string" ? error.name : "";
    const constructor = (error as object).constructor?.name;
    return (name && name !== "Error" ? name : constructor) || name || "Error";
  } catch {
    return "Error";
  }
}

export function errorMessage(error: unknown): string {
  try {
    if (isErrorLike(error)) return String(error.message ?? "");
    // The values of a thrown object can be anything, a secret too, so only its keys are named.
    if (typeof error === "object" && error !== null)
      return `An object was thrown with the keys: ${Object.keys(error).slice(0, 20).join(", ")}`;
    return String(error);
  } catch {
    return "";
  }
}

/** The frames only: the type and the message have fields of their own. */
export function stackTrace(error: unknown, { includeStackTrace, maxStackTraceLines }: StackRules): string {
  if (!includeStackTrace || !isErrorLike(error)) return "";
  let stack: string;
  try {
    if (typeof error.stack !== "string") return "";
    stack = error.stack.replace(/\r\n?/g, "\n");
  } catch {
    return "";
  }
  // A message can have several lines, and lines that look like frames.
  const message = errorMessage(error).replace(/\r\n?/g, "\n");
  const start = message ? stack.indexOf(message) : -1;
  const lines = stack.slice(start < 0 ? 0 : start + message.length).split("\n");
  const first = lines.findIndex((line) => /^\s+at /.test(line));
  if (first < 0) return "";
  const frames = lines.slice(first);
  if (maxStackTraceLines <= 0 || frames.length <= maxStackTraceLines) return frames.join("\n");
  return (
    frames.slice(0, maxStackTraceLines).join("\n") +
    `\n... truncated (${frames.length - maxStackTraceLines} more lines)`
  );
}

function inner(error: unknown, rules: StackRules, seen: unknown[]): InnerException | null {
  if (!isErrorLike(error)) return null;
  let cause: unknown;
  try {
    cause = error.cause ?? (Array.isArray(error.errors) ? (error.errors as unknown[])[0] : undefined);
  } catch {
    return null;
  }
  // A cause may point back at an error above it.
  if (cause === undefined || cause === null || seen.includes(cause) || seen.length > MAX_DEPTH) return null;
  return {
    type: errorType(cause),
    message: errorMessage(cause),
    stackTrace: rules.includeStackTrace ? stackTrace(cause, rules) : null,
    innerException: inner(cause, rules, [...seen, cause]),
  };
}

// Errors of another realm (vm, some test runners) are not `instanceof Error`.
function isErrorLike(error: unknown): error is ErrorLike {
  if (error instanceof Error) return true;
  return typeof error === "object" && error !== null && "message" in error && "stack" in error;
}

/**
 * Whether the error is the app's way to answer 4xx, such as `createError(404)` or a failed validation. The
 * integrations do not send those: the request itself shows the status.
 */
export function isClientError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const { status, statusCode } = error as { status?: unknown; statusCode?: unknown };
  // On the reply of Fastify `status` is a method.
  const code = typeof status === "number" ? status : statusCode;
  return typeof code === "number" && code >= 400 && code < 500;
}
