import {
  Catch,
  Injectable,
  Module,
  type ArgumentsHost,
  type CallHandler,
  type ExecutionContext,
  type NestInterceptor,
} from "@nestjs/common";
import { APP_FILTER, APP_INTERCEPTOR, BaseExceptionFilter, HttpAdapterHost } from "@nestjs/core";
import type { FastifyInstance } from "fastify";
import { tap, type Observable } from "rxjs";
import { metriquee as express } from "./express.js";
import { metriquee as fastify } from "./fastify.js";
import { state } from "./state.js";

/** Errors nobody else handles, also those of guards and middleware. Answers them as Nest does. */
class MetriqueeExceptionFilter extends BaseExceptionFilter {
  override catch(error: unknown, host: ArgumentsHost): void {
    unhandledError(error, host);
    // GraphQL and microservices have no HTTP response here and answer what is thrown.
    if (host.getType() !== "http") throw error;
    super.catch(error, host);
  }
}

/** The errors of handlers and pipes, also when the app has a filter of its own for them. */
class MetriqueeInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    return next.handle().pipe(tap({ error: (error: unknown) => unhandledError(error, context) }));
  }
}

/**
 * Finds the route template of the requests and sends the errors of the app, which are answered as before. Add
 * it to the imports of the root module. It works with the Express and the Fastify adapter.
 *
 * Errors that the app answers with a 4xx status, such as `NotFoundException`, are not sent: they are answers,
 * not failures.
 */
export class MetriqueeModule {
  constructor(host: HttpAdapterHost) {
    const adapter = host.httpAdapter;
    // There is none in an application context or a microservice.
    if (adapter?.getType() === "express") adapter.use(express());
    else if (adapter?.getType() === "fastify")
      fastify(adapter.getInstance<FastifyInstance>(), {}, () => undefined);
  }
}

// The decorators are called as functions: with decorator syntax the build would depend on how the compiler
// supports the old kind that Nest uses.
Catch()(MetriqueeExceptionFilter);
Injectable()(MetriqueeInterceptor);
Reflect.defineMetadata("design:paramtypes", [HttpAdapterHost], MetriqueeModule);
Module({
  providers: [
    { provide: APP_FILTER, useClass: MetriqueeExceptionFilter },
    { provide: APP_INTERCEPTOR, useClass: MetriqueeInterceptor },
  ],
})(MetriqueeModule);

function unhandledError(error: unknown, host: ArgumentsHost): void {
  const client = state().client;
  if (!client) return;
  // The request of Fastify has the one of Node in `raw`.
  const request = host.getType() === "http" ? host.switchToHttp().getRequest() : undefined;
  client.unhandledError(error, client.scope(request?.raw ?? request));
}
