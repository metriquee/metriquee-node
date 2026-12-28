export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { init } = await import("@metriquee/node");
    init({ connectionString: process.env.CONNECTION, http: { excludedPaths: ["/api/control"] } });
  }
}
export { onRequestError } from "@metriquee/node/nextjs";
