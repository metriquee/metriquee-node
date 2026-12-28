import type { Client } from "./client.js";
import type { RegisteredCheck } from "./health.js";
import type { Instrumentations } from "./tracing.js";

interface State {
  client: Client | null;
  /** Node's HTTP servers are patched once for the whole process and stay patched. */
  httpPatched: boolean;
  /** So are the loggers. */
  logsPatched: boolean;
  /** Above 0 while `console` is not collected, see log-sources.ts. */
  quiet: number;
  instrumentations: Instrumentations;
  /** By name. They can be added before `init` and at any time after it. */
  healthChecks: Map<string, RegisteredCheck>;
}

const KEY = Symbol.for("metriquee.node.v1");

/**
 * What the ESM and the CommonJS copy of this package share. An app can load both, for example with an ESM
 * `instrument.js` and a CommonJS server, and they must be one SDK.
 */
export function state(): State {
  const holder = globalThis as { [KEY]?: State };
  return (holder[KEY] ??= {
    client: null,
    httpPatched: false,
    logsPatched: false,
    quiet: 0,
    instrumentations: { http: null, undici: null },
    healthChecks: new Map(),
  });
}
