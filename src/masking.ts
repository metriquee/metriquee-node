export const MASK = "***";

export const DEFAULT_MASKED_FIELDS: readonly string[] = [
  "password",
  "passwd",
  "pwd",
  "secret",
  "token",
  "access_token",
  "refresh_token",
  "apikey",
  "api_key",
  "authorization",
  "cardnumber",
  "cvv",
  "cvc",
  "pin",
  "iban",
  "ssn",
  "otp",
  "privatekey",
  "clientsecret",
  "connectionstring",
];

export const DEFAULT_SENSITIVE_HEADERS: readonly string[] = [
  "authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
  "proxy-authorization",
];

/** Shorter entries, such as `pin`, must be a whole word of the name: `shipping` is not sensitive. */
const WHOLE_WORD_LENGTH = 3;

/** Hides the values of sensitive names. Every value the SDK sends goes through one of these methods. */
export class Masker {
  private readonly entries: string[];
  private readonly headers: Set<string>;
  // Names repeat all the time. The size is limited because names can come from outside.
  private readonly known = new Map<string, boolean>();

  constructor(
    fields: readonly string[] = DEFAULT_MASKED_FIELDS,
    headers: readonly string[] = DEFAULT_SENSITIVE_HEADERS,
  ) {
    this.entries = [...new Set(fields.map((field) => words(field).join("")).filter(Boolean))];
    this.headers = new Set(headers.map((header) => header.toLowerCase()));
  }

  isSensitive(name: string): boolean {
    let result = this.known.get(name);
    if (result === undefined) {
      const parts = words(name);
      const compact = parts.join("");
      result = this.entries.some((entry) =>
        entry.length <= WHOLE_WORD_LENGTH
          ? compact === entry || parts.includes(entry)
          : compact.includes(entry),
      );
      if (name.length <= 128 && this.known.size < 2_000) this.known.set(name, result);
    }
    return result;
  }

  maskHeaders(headers: Record<string, string[]>): Record<string, string[]> {
    const masked: [string, string[]][] = Object.entries(headers).map(([name, values]) => {
      const lower = name.toLowerCase();
      if (this.headers.has(lower) || this.isSensitive(name)) return [name, [MASK]];
      return [name, lower === "referer" ? values.map((value) => this.maskQuery(value)) : values];
    });
    return Object.fromEntries(masked);
  }

  /** Masks sensitive query parameters of a URL. The rest of the text stays as it is. */
  maskQuery(url: string): string {
    const start = url.indexOf("?") + 1;
    if (start === 0) return url;
    const hash = url.indexOf("#", start);
    const end = hash < 0 ? url.length : hash;
    return url.slice(0, start) + this.maskPairs(url.slice(start, end)) + url.slice(end);
  }

  /** Masks sensitive values of `a=1&b=2`: a query string or a form body. */
  maskPairs(text: string): string {
    if (text === "") return text;
    return text
      .split("&")
      .map((pair) => {
        const equals = pair.indexOf("=");
        const key = equals < 0 ? pair : pair.slice(0, equals);
        return this.isSensitive(decode(key)) ? `${key}=${MASK}` : pair;
      })
      .join("&");
  }

  /**
   * Masks the whole value of every sensitive name, at any depth. Undefined when the text is not JSON.
   * The text is changed in place, not written again from objects: numbers keep their digits, and a name
   * that appears twice is masked twice.
   */
  maskJson(text: string): string | undefined {
    try {
      JSON.parse(text);
    } catch {
      return undefined;
    }
    let result = "";
    let copied = 0;
    let at = 0;
    while (at < text.length) {
      if (text[at] !== '"') {
        at++;
        continue;
      }
      const end = stringEnd(text, at);
      const colon = skipSpace(text, end);
      if (text[colon] === ":" && this.isSensitive(JSON.parse(text.slice(at, end)) as string)) {
        const value = skipSpace(text, colon + 1);
        result += `${text.slice(copied, value)}"${MASK}"`;
        copied = at = valueEnd(text, value);
      } else {
        at = end;
      }
    }
    return result + text.slice(copied);
  }
}

/** `userPin`, `user_pin` and `USER-PIN` are all `user`, `pin`; `APIKey` is `api`, `key`. */
function words(name: string): string[] {
  return name
    .replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2")
    .replace(/([\p{L}\p{N}])(\p{Lu})(?=\p{Ll})/gu, "$1 $2")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

function decode(text: string): string {
  try {
    return decodeURIComponent(text.replaceAll("+", " "));
  } catch {
    return text;
  }
}

// The three functions below walk through text that is known to be valid JSON.

function stringEnd(text: string, start: number): number {
  let at = start + 1;
  while (text[at] !== '"') at += text[at] === "\\" ? 2 : 1;
  return at + 1;
}

function skipSpace(text: string, at: number): number {
  while (text[at] === " " || text[at] === "\n" || text[at] === "\r" || text[at] === "\t") at++;
  return at;
}

function valueEnd(text: string, start: number): number {
  let depth = 0;
  let at = start;
  do {
    const char = text[at]!;
    if (char === '"') {
      at = stringEnd(text, at);
      continue;
    }
    if (char === "{" || char === "[") depth++;
    else if (char === "}" || char === "]") depth--;
    else if (depth === 0) {
      // A number, true, false or null.
      while (at < text.length && !/[\s,}\]]/.test(text[at]!)) at++;
      return at;
    }
    at++;
  } while (depth > 0);
  return at;
}
