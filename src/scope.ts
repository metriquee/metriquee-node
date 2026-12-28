import { randomBytes } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { MetriqueeUser, Tags } from "./events.js";
import { nextRoute } from "./routes.js";

const MAX_TAGS = 50;
const MAX_KEY_LENGTH = 64;
const MAX_VALUE_LENGTH = 200;

/** What is known about one request while it runs. */
export class RequestScope {
  user: MetriqueeUser | null = null;
  /** An error of this request was sent, so its HTTP event is sent whatever the sample rate. */
  exceptionSent = false;
  /** Errors that reached the framework. Whether they are failures is known with the answer. */
  readonly unhandled = new Set<unknown>();
  /** The response is over. */
  closed = false;
  /** The W3C trace id of the request, or one of its own when the request is not traced. */
  traceId = randomBytes(16).toString("hex");
  private readonly tags = new Map<string, string>();
  private template: string | null = null;

  constructor(
    readonly request: IncomingMessage,
    readonly method: string,
    /** Without the query string. */
    readonly path: string,
  ) {}

  /** The route template as it is sent. The framework integration sets it once a route matched. */
  get route(): string | null {
    return this.template ?? nextRoute(this.request);
  }

  set route(route: string | null) {
    this.template = route;
  }

  setTag(key: string, value: string | null | undefined): void {
    if (value === null || value === undefined) this.tags.delete(key);
    else this.tags.set(key, value);
  }

  /** The tags of the request with `extra` on top, within the limits. */
  tagsWith(extra?: Record<string, unknown> | null): Tags | null {
    return limitTags([...this.tags, ...Object.entries(extra ?? {})]);
  }
}

/** Trims keys, drops blank and long ones, cuts long values and keeps the first 50. */
export function limitTags(tags: Iterable<readonly [string, unknown]> | null | undefined): Tags | null {
  const merged = new Map<string, unknown>();
  for (const [key, value] of tags ?? []) merged.set(key, value);

  const result = new Map<string, string>();
  for (const [name, value] of merged) {
    if (result.size === MAX_TAGS) break;
    const key = name.trim();
    if (!key || key.length > MAX_KEY_LENGTH || value === null || value === undefined) continue;
    result.set(key, String(value).slice(0, MAX_VALUE_LENGTH));
  }
  return result.size > 0 ? Object.fromEntries(result) : null;
}

export function limitUser(user: MetriqueeUser | null | undefined): MetriqueeUser | null {
  if (!user) return null;
  // Ids are often numbers in JavaScript.
  const field = (value: unknown) =>
    value === null || value === undefined ? null : String(value).trim().slice(0, MAX_VALUE_LENGTH) || null;
  const limited = { id: field(user.id), email: field(user.email), name: field(user.name) };
  return limited.id || limited.email || limited.name ? limited : null;
}
