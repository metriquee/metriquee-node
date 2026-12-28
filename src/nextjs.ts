import { normalizeBracketRoute } from "./routes.js";
import { state } from "./state.js";

// `instrumentation.ts` is bundled for the Edge runtime too, so nothing here may import a Node module.

/** The part of Next's error context that is used here. */
interface ErrorContext {
  /** The file of the route: `/shop/[slug]`. */
  routePath: string;
  routeType: string;
}

/**
 * Sends the errors of route handlers, server components, server actions and API routes. Export it from
 * `instrumentation.ts`:
 *
 * ```ts
 * export async function register() {
 *   if (process.env.NEXT_RUNTIME === "nodejs") {
 *     const { init } = await import("@metriquee/node");
 *     init({
 *       connectionString: process.env.METRIQUEE_CONNECTION_STRING,
 *       http: { excludedPaths: ["/_next"] },
 *     });
 *   }
 * }
 * export { onRequestError } from "@metriquee/node/nextjs";
 * ```
 *
 * Only the Node.js runtime is covered; in the Edge runtime it does nothing.
 */
export function onRequestError(error: unknown, _request: unknown, context: Readonly<ErrorContext>): void {
  const client = state().client;
  if (!client) return;
  const scope = client.scope();
  // Kept now, because rendering the error page replaces the route Next has on the request.
  if (scope && context.routeType !== "proxy")
    scope.route = scope.route ?? normalizeBracketRoute(context.routePath);
  client.unhandledError(error, scope);
}
