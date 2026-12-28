import type { Client } from "./client.js";

interface State {
  client: Client | null;
  /** Node's HTTP servers are patched once for the whole process and stay patched. */
  httpPatched: boolean;
}

const KEY = Symbol.for("metriquee.node.v1");

/**
 * What the ESM and the CommonJS copy of this package share. An app can load both, for example with an ESM
 * `instrument.js` and a CommonJS server, and they must be one SDK.
 */
export function state(): State {
  const holder = globalThis as { [KEY]?: State };
  return (holder[KEY] ??= { client: null, httpPatched: false });
}
