import type { FastifyPluginCallback } from "fastify";
import { isClientError } from "./exceptions.js";
import { normalizeColonRoute } from "./routes.js";
import { state } from "./state.js";

/**
 * Finds the route template of the requests and sends the errors of the app, which Fastify then answers as
 * before: `await app.register(metriquee)`. It works for the routes of the whole app.
 *
 * Errors that are answered with a 4xx status are not sent: they are answers, not failures.
 */
export const metriquee: FastifyPluginCallback = (app, _options, done) => {
  app.addHook("onRequest", (request, _reply, next) => {
    const scope = state().client?.scope(request.raw);
    if (scope) scope.route = normalizeColonRoute(request.routeOptions.url);
    next();
  });
  app.addHook("onError", (request, reply, error, next) => {
    const client = state().client;
    // A status set by the handler wins over the one of the error.
    if (client && !isClientError(reply.statusCode >= 400 ? reply : error))
      client.captureException(error, false, null, client.scope(request.raw));
    next();
  });
  done();
};

// What `fastify-plugin` does: without it the hooks would only see the routes registered inside the plugin.
Object.assign(metriquee, {
  [Symbol.for("skip-override")]: true,
  [Symbol.for("fastify.display-name")]: "@metriquee/node",
  [Symbol.for("plugin-meta")]: { name: "@metriquee/node", fastify: "5.x" },
});
