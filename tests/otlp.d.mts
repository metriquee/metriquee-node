export interface OtlpSpan {
  traceId: string;
  spanId: string;
  parentSpanId: string;
  name: string;
  /** 1 internal, 2 server, 3 client. */
  kind: number;
  attributes: Record<string, unknown>;
  resource: Record<string, unknown>;
}

/** The spans of an OTLP/HTTP protobuf request. */
export function decodeSpans(body: Uint8Array): OtlpSpan[];
