import { notFound } from "next/navigation";

export const dynamic = "force-dynamic";

export default async function Page({ params }: { params: Promise<{ path: string[] }> }) {
  const [first] = (await params).path;
  if (first === "none") notFound();
  if (first === "bad") throw new Error("component failed");
  return <p>{first}</p>;
}
