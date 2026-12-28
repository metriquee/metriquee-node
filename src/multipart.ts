import { cut, formatSize, READ_LIMIT_BYTES, type CapturedBody } from "./body.js";
import { MASK } from "./masking.js";

/**
 * Of a multipart body only the names, file names, types and sizes of the parts are sent. `more` says that
 * `data` is only the beginning of the body.
 */
export function summarizeMultipart(
  data: Buffer,
  contentType: string,
  declaredBytes: number | null,
  more: boolean,
  maxBodyBytes: number,
): CapturedBody {
  const size = declaredBytes === null ? "" : `, ${formatSize(declaredBytes)}`;
  const lines = [`[multipart/form-data${size}]`];
  const boundary = parameter(contentType, "boundary");
  if (boundary) lines.push(...parts(data, `--${boundary}`, more));
  return cut(lines.join("\n"), maxBodyBytes);
}

function parts(data: Buffer, delimiter: string, more: boolean): string[] {
  const lines: string[] = [];
  const unfinished = more
    ? `(further parts not read: over ${formatSize(READ_LIMIT_BYTES)})`
    : "(malformed multipart body)";

  let at = data.indexOf(delimiter);
  while (at >= 0) {
    at += delimiter.length;
    if (data.toString("latin1", at, at + 2) === "--") return lines;
    const headersEnd = data.indexOf("\r\n\r\n", at);
    if (headersEnd < 0) break;
    const headers = partHeaders(data.toString("utf8", at, headersEnd));
    const start = headersEnd + 4;
    // An empty part: its delimiter begins with the line break that ends the headers.
    const end = data.indexOf(`\r\n${delimiter}`, start - 2);
    if (end < 0 && !more) break;

    const disposition = headers.get("content-disposition") ?? "";
    const name = parameter(disposition, "name") ?? "";
    const file = extendedParameter(disposition, "filename") ?? parameter(disposition, "filename");
    const bytes = formatSize(Math.max(0, (end < 0 ? data.length : end) - start));
    lines.push(
      file === undefined
        ? `name="${name}" = ${MASK}`
        : `name="${name}"; filename="${file}"; content-type=${headers.get("content-type") ?? "unknown"}; ` +
            `size=${end < 0 ? "over " : ""}${bytes}`,
    );
    if (end < 0) break;
    at = end + 2;
  }
  return [...lines, unfinished];
}

function partHeaders(text: string): Map<string, string> {
  return new Map(
    text
      .split("\r\n")
      .filter((line) => line.includes(":"))
      .map((line) => {
        const colon = line.indexOf(":");
        return [line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim()];
      }),
  );
}

/** `name="a"` or `name=a` of a header value. */
function parameter(header: string, name: string): string | undefined {
  const match = new RegExp(`;\\s*${name}\\s*=\\s*(?:"((?:[^"\\\\]|\\\\.)*)"|([^;\\s]*))`, "i").exec(header);
  return match?.[1]?.replace(/\\(["\\])/g, "$1") ?? match?.[2];
}

/** `filename*=UTF-8''a%20b.txt` (RFC 5987). */
function extendedParameter(header: string, name: string): string | undefined {
  const value = new RegExp(`;\\s*${name}\\*\\s*=\\s*utf-8'[^']*'([^;\\s]*)`, "i").exec(header)?.[1];
  try {
    return value === undefined ? undefined : decodeURIComponent(value);
  } catch {
    return undefined;
  }
}
