import { promisify } from "node:util";
import * as zlib from "node:zlib";
import { READ_LIMIT_BYTES } from "./body.js";

type Decompress = (data: Buffer, options: { maxOutputLength: number }) => Promise<Buffer>;

const ENCODINGS: Record<string, Decompress> = {
  gzip: promisify(zlib.gunzip) as Decompress,
  "x-gzip": promisify(zlib.gunzip) as Decompress,
  deflate: promisify(zlib.inflate) as Decompress,
  br: promisify(zlib.brotliDecompress) as Decompress,
  zstd: promisify(zlib.zstdDecompress) as Decompress,
};

/** Rejects when the encoding is unknown or the data is broken. The output never grows past the read limit. */
export async function decompress(data: Buffer, encoding: string): Promise<Buffer | "too_large"> {
  const run = ENCODINGS[encoding.trim().toLowerCase()];
  if (!run) throw new Error("unknown encoding");
  try {
    return await run(data, { maxOutputLength: READ_LIMIT_BYTES });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE") return "too_large";
    throw error;
  }
}
