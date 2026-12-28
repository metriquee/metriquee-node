/** Where the data goes and the key it is sent with. */
export interface Connection {
  /** Scheme, host and path, without a trailing `/`. */
  baseUrl: string;
  key: string;
}

/**
 * Reads `scheme://<key>@host[:port][/path]`. An empty string means the SDK is switched off (null); a
 * malformed one throws, so that a typo is found at startup and not by missing data.
 */
export function parseConnectionString(value: string | null | undefined): Connection | null {
  if (!value?.trim()) return null;

  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw invalid("it is not a URL");
  }
  if (!url.host) throw invalid("it has no host");
  if (!url.username) throw invalid("it has no ingest key");

  let key: string;
  try {
    key = decodeURIComponent(url.username);
  } catch {
    throw invalid("the ingest key is not URL-encoded correctly");
  }
  return { baseUrl: `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, "")}`, key };
}

// The value itself is never part of the message: it holds the key.
function invalid(reason: string): Error {
  return new Error(
    `The Metriquee connection string is invalid: ${reason}. ` +
      "Expected scheme://<ingest key>@host[:port], for example https://mk_abc@metriquee.example.com",
  );
}
