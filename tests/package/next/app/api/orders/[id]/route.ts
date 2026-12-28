import { captureException, setTag } from "@metriquee/node";

export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  setTag("order", id);
  if (id === "handled") captureException(new Error("handled"));
  if (id === "bad") throw new Error("route failed");
  return Response.json({ id });
}
