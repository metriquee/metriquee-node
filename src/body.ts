import type { BodyStatus } from "./events.js";
import type { Masker } from "./masking.js";
import { summarizeMultipart } from "./multipart.js";

/** A larger body is not masked, so it is not sent either. */
export const READ_LIMIT_BYTES = 1024 * 1024;

export const DEFAULT_CONTENT_TYPES: readonly string[] = [
  "application/json",
  "*+json",
  "text/*",
  "application/xml",
  "*+xml",
  "application/x-www-form-urlencoded",
];

export interface CapturedBody {
  text: string | null;
  status: BodyStatus | null;
}

export interface BodyRules {
  masker: Masker;
  contentTypes: readonly string[];
  maxBodyBytes: number;
}

const NOTHING: CapturedBody = { text: null, status: null };

/** `Application/JSON; charset=utf-8` is `application/json`; an empty type is null. */
export function mediaType(contentType: string | null | undefined): string | null {
  return contentType?.split(";", 1)[0]!.trim().toLowerCase() || null;
}

export function isCapturedType(contentType: string | null | undefined, patterns: readonly string[]): boolean {
  const type = mediaType(contentType);
  if (!type) return false;
  return patterns.some((entry) => {
    const pattern = entry.trim().toLowerCase();
    if (pattern.startsWith("*")) return type.endsWith(pattern.slice(1));
    if (pattern.endsWith("/*")) return type.startsWith(pattern.slice(0, -1));
    return type === pattern;
  });
}

/** What is sent in the place of a body that is not text. */
export function binaryMarker(contentType: string | null | undefined, bytes: number | null): string {
  const type = mediaType(contentType) ?? "unknown";
  return bytes === null ? `[binary: ${type}]` : `[binary: ${type}, ${formatSize(bytes)}]`;
}

export function formatSize(bytes: number): string {
  const oneDecimal = (value: number) => String(Math.round(value * 10) / 10);
  if (bytes >= 1024 * 1024) return `${oneDecimal(bytes / (1024 * 1024))} MB`;
  if (bytes >= 1024) return `${oneDecimal(bytes / 1024)} KB`;
  return `${bytes} B`;
}

/**
 * Collects a copy of a body while it passes by. Only a text body within the read limit is kept; of the
 * others only the size is counted.
 */
export class BodyCollector {
  private chunks: Buffer[] = [];
  private kept = 0;
  /** Every byte that passed. */
  total = 0;

  constructor(
    private readonly contentType: string | null,
    private readonly declaredBytes: number | null,
    private readonly rules: BodyRules,
    private readonly encoding: string | null = null,
  ) {}

  private get isMultipart(): boolean {
    return mediaType(this.contentType) === "multipart/form-data";
  }

  private get keeps(): boolean {
    if (this.isMultipart) return this.kept <= READ_LIMIT_BYTES;
    return (
      isCapturedType(this.contentType, this.rules.contentTypes) &&
      this.total <= READ_LIMIT_BYTES &&
      (this.declaredBytes ?? 0) <= READ_LIMIT_BYTES
    );
  }

  add(chunk: Buffer): void {
    this.total += chunk.length;
    if (this.keeps) {
      // A copy: the app may reuse its buffer after the write.
      this.chunks.push(Buffer.from(chunk));
      this.kept += chunk.length;
    } else if (!this.isMultipart) {
      this.chunks = [];
    }
  }

  /** The body as it is sent. `decompress` is only called for a compressed text body. */
  async finish(
    decompress: (data: Buffer, encoding: string) => Promise<Buffer | "too_large">,
  ): Promise<CapturedBody> {
    const { contentType, declaredBytes, rules, total } = this;
    if (contentType === null || (total === 0 && !declaredBytes)) return NOTHING;
    if (this.isMultipart)
      return summarizeMultipart(
        Buffer.concat(this.chunks),
        contentType,
        declaredBytes,
        total > this.kept,
        rules.maxBodyBytes,
      );
    if (!isCapturedType(contentType, rules.contentTypes))
      return { text: binaryMarker(contentType, declaredBytes ?? total), status: "binary" };
    const bytes = Math.max(total, declaredBytes ?? 0);
    if (bytes > READ_LIMIT_BYTES) return omitted(formatSize(bytes), "too_large");

    let data = Buffer.concat(this.chunks);
    if (this.encoding && data.length > 0) {
      try {
        const plain = await decompress(data, this.encoding);
        if (plain === "too_large") return omitted(`over ${formatSize(READ_LIMIT_BYTES)}`, "too_large");
        data = Buffer.from(plain);
      } catch {
        return omitted("could not be decompressed", "unmaskable");
      }
    }
    return processBody(new TextDecoder().decode(data), data.length, contentType, rules);
  }
}

/** Masks and cuts the text of a body. */
export function processBody(
  text: string,
  totalBytes: number,
  contentType: string | null,
  { masker, maxBodyBytes }: Omit<BodyRules, "contentTypes">,
): CapturedBody {
  if (text === "") return NOTHING;
  if (totalBytes > READ_LIMIT_BYTES) return omitted(formatSize(totalBytes), "too_large");
  const type = mediaType(contentType);
  if (type === "application/x-www-form-urlencoded") return cut(masker.maskPairs(text), maxBodyBytes);
  // JSON is masked whatever the declared type is.
  const json = masker.maskJson(text);
  if (json !== undefined) return cut(json, maxBodyBytes);
  // Sending JSON that could not be masked could leak a secret.
  if (type === "application/json" || type?.endsWith("+json"))
    return omitted("could not be masked", "unmaskable");
  return cut(text, maxBodyBytes);
}

function omitted(reason: string, status: BodyStatus): CapturedBody {
  return { text: `[body omitted: ${reason}]`, status };
}

/** At most `maxBytes` of UTF-8, never half a character. */
export function cut(text: string, maxBytes: number): CapturedBody {
  if (text.trim() === "") return NOTHING;
  if (maxBytes <= 0 || Buffer.byteLength(text) <= maxBytes) return { text, status: "full" };
  const bytes = Buffer.from(text);
  let end = maxBytes;
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
  return { text: bytes.toString("utf8", 0, end), status: "truncated" };
}
