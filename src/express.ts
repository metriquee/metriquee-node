import { tracingChannel } from "node:diagnostics_channel";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isClientError } from "./exceptions.js";
import { normalizeColonRoute } from "./routes.js";
import { state } from "./state.js";

type Next = (error?: unknown) => void;
type Path = string | RegExp | Path[];

/** The parts of an Express request that are used here, the same in Express 4 and 5. */
interface ExpressRequest extends IncomingMessage {
  baseUrl?: string;
  route?: Route;
}
interface Route {
  path: Path;
  stack: unknown[];
}

/** What router 2.3 (Express 5.3) publishes for every middleware, mounted router and handler. */
interface LayerStart {
  req: ExpressRequest;
  /** The pattern that matched. */
  route?: Path;
  layer: { match(path: string): { path: string } | false };
}

/** For each request in an Express app: the concrete base URL of every mounted router, and its pattern. */
const mounts = new WeakMap<IncomingMessage, Map<string, string>>();
let subscribed = false;

/**
 * Finds the route template of the requests: `/api/orders/{id}`. Add it before everything else:
 * `app.use(metriquee())`.
 *
 * Before Express 5.3 the parameters in the path of a mounted router (`app.use("/shops/:shop", router)`) are
 * not known, so that part of the template has the value from the URL.
 */
export function metriquee() {
  return (req: IncomingMessage, _res: ServerResponse, next: Next): void => {
    if (state().client && !mounts.has(req)) {
      subscribe();
      mounts.set(req, new Map([["", ""]]));
      watchRoute(req);
    }
    next();
  };
}

/**
 * Sends the errors of the app and passes them on unchanged. Add it after the routes and before the error
 * handlers of the app: `app.use(metriqueeErrorHandler())`.
 *
 * Errors with a 4xx status are not sent: they are answers, not failures.
 */
export function metriqueeErrorHandler() {
  // Express recognises an error handler by its four parameters.
  return (error: unknown, req: IncomingMessage, _res: ServerResponse, next: Next): void => {
    const client = state().client;
    if (client && !isClientError(error)) client.captureException(error, false, null, client.scope(req));
    next(error);
  };
}

// Express assigns `req.route` when a route matches, and only then is `baseUrl` the one of its router: after
// an error both the response and the error handlers see the one of the app.
function watchRoute(req: ExpressRequest): void {
  let current = req.route;
  Object.defineProperty(req, "route", {
    configurable: true,
    enumerable: true,
    get: () => current,
    set(route: Route | undefined) {
      current = route;
      if (route) setRoute(req, route.path);
    },
  });
}

function setRoute(req: ExpressRequest, path: Path): void {
  const scope = state().client?.scope(req);
  if (!scope) return;
  const base = req.baseUrl ?? "";
  // A regular expression has no readable template. Of several paths the one that matched comes later, with
  // the handler.
  scope.route =
    typeof path === "string"
      ? normalizeColonRoute(`${mounts.get(req)?.get(base) ?? escape(base)}/${path}`)
      : null;
}

function subscribe(): void {
  if (subscribed) return;
  subscribed = true;
  tracingChannel("express.router.request").start.subscribe((message) => {
    const { req, route: pattern, layer } = message as LayerStart;
    const known = mounts.get(req);
    if (!known || typeof pattern !== "string") return;
    if (req.route?.stack.includes(layer)) {
      if (typeof req.route.path !== "string") setRoute(req, pattern);
      return;
    }
    const base = req.baseUrl ?? "";
    if (base === "" || pattern === "/") return;
    // The router it is mounted on is the one whose base URL leaves exactly what the pattern matches.
    const parent = [...known.keys()]
      .filter((url) => url !== base && base.startsWith(url) && matches(layer, base.slice(url.length)))
      .sort((a, b) => b.length - a.length)[0];
    if (parent !== undefined) known.set(base, `${known.get(parent)}/${pattern}`);
  });
}

function matches(layer: LayerStart["layer"], path: string): boolean {
  const match = layer.match(path);
  return match !== false && match.path === path;
}

// A part of a real URL inside a template: its special characters are only characters.
function escape(url: string): string {
  return url.replace(/[\\:*{}()?+]/g, "\\$&");
}
