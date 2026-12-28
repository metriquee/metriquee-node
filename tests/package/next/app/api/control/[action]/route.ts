import { close } from "@metriquee/node";

/** `ready` only answers. `close` sends what is waiting, so the check need not wait for the next batch. */
export async function GET(_request: Request, { params }: { params: Promise<{ action: string }> }) {
  if ((await params).action === "close") await close();
  return Response.json({});
}
