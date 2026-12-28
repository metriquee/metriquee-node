// Next bundles instrumentation.ts for the Edge runtime when a route uses it.
export const runtime = "edge";

export function GET() {
  return Response.json({ runtime });
}
