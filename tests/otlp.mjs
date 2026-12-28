// The little of OTLP's protobuf that the tests look at. OpenTelemetry for JavaScript only writes it.

/** The fields of a message: numbers for varints, bytes for the rest. */
function* fields(bytes) {
  let at = 0;
  const varint = () => {
    let value = 0n;
    for (let shift = 0n; ; shift += 7n) {
      const byte = bytes[at++];
      value |= BigInt(byte & 0x7f) << shift;
      if (byte < 0x80) return Number(value);
    }
  };
  while (at < bytes.length) {
    const tag = varint();
    const wire = tag & 7;
    if (wire === 0) yield [tag >> 3, varint()];
    else {
      const size = wire === 1 ? 8 : wire === 5 ? 4 : varint();
      yield [tag >> 3, bytes.subarray(at, (at += size))];
    }
  }
}

const all = (bytes, number) => [...fields(bytes)].filter(([field]) => field === number).map(([, v]) => v);
const first = (bytes, number, fallback = new Uint8Array()) => all(bytes, number)[0] ?? fallback;
const text = (bytes) => Buffer.from(bytes).toString("utf8");
const hex = (bytes) => Buffer.from(bytes).toString("hex");

function attributes(message, number) {
  const entries = all(message, number).map((pair) => {
    const [[type, value] = []] = fields(first(pair, 2));
    return [text(first(pair, 1)), type === 1 ? text(value) : type === 2 ? value === 1 : value];
  });
  return Object.fromEntries(entries);
}

export function decodeSpans(body) {
  return all(body, 1).flatMap((resourceSpans) => {
    const resource = attributes(first(resourceSpans, 1), 1);
    return all(resourceSpans, 2)
      .flatMap((scopeSpans) => all(scopeSpans, 2))
      .map((span) => ({
        traceId: hex(first(span, 1)),
        spanId: hex(first(span, 2)),
        parentSpanId: hex(first(span, 4)),
        name: text(first(span, 5)),
        kind: first(span, 6, 0),
        attributes: attributes(span, 9),
        resource,
      }));
  });
}
