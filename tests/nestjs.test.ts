import "reflect-metadata";
import {
  BadGatewayException,
  Catch,
  Controller,
  Get,
  Module,
  NotFoundException,
  Param,
  ParseIntPipe,
  Post,
  UseGuards,
  type ArgumentsHost,
  type INestApplication,
} from "@nestjs/common";
import { BaseExceptionFilter, HttpAdapterHost, NestFactory } from "@nestjs/core";
import { FastifyAdapter } from "@nestjs/platform-fastify";
import { afterEach, describe, expect, it } from "vitest";
import { setUser } from "../src/index.js";
import { MetriqueeModule } from "../src/nestjs.js";
import { testApp } from "./app.js";

const { start, sent } = testApp();
const apps: INestApplication[] = [];
afterEach(() => Promise.all(apps.splice(0).map((app) => app.close())));

class Orders {
  get(id: number) {
    return { id };
  }
  async create() {
    setUser({ id: 7 });
    await Promise.resolve();
    throw new RangeError("no stock");
  }
  missing() {
    throw new NotFoundException();
  }
  gateway() {
    throw new BadGatewayException("upstream");
  }
  guarded() {
    return "never";
  }
}
const guard = {
  canActivate(): boolean {
    throw new Error("guard");
  },
};
// The test runner has no support for the decorators of Nest, so they are called as functions.
const on = (name: keyof Orders, ...decorators: MethodDecorator[]) => {
  for (const decorate of decorators)
    decorate(Orders.prototype, name, Object.getOwnPropertyDescriptor(Orders.prototype, name)!);
};
on("get", Get(":id"));
on("create", Post(":id/items"));
on("missing", Get("missing/:what"));
on("gateway", Get("gateway/:what"));
on("guarded", Get("guarded/:what"), UseGuards(guard));
Param("id", ParseIntPipe)(Orders.prototype, "get", 0);
Controller("orders")(Orders);

class AppModule {}
Module({ imports: [MetriqueeModule], controllers: [Orders] })(AppModule);

class CatchAll extends BaseExceptionFilter {
  override catch(_error: unknown, host: ArgumentsHost) {
    const response = host.switchToHttp().getResponse();
    this.applicationRef!.reply(response, { mine: true }, 503);
  }
}
Catch()(CatchAll);

const adapters = { Express: () => undefined, Fastify: () => new FastifyAdapter() };

for (const [name, adapter] of Object.entries(adapters))
  describe(`NestJS with ${name}`, () => {
    async function listen(prepare?: (app: INestApplication) => void) {
      const http = adapter();
      const app = await (http
        ? NestFactory.create(AppModule, http, { logger: false })
        : NestFactory.create(AppModule, { logger: false }));
      apps.push(app);
      app.setGlobalPrefix("api");
      prepare?.(app);
      await app.listen(0, "127.0.0.1");
      return `http://127.0.0.1:${app.getHttpServer().address().port}/api/orders`;
    }

    it("sends the routes and the errors, and Nest answers", async () => {
      start();
      const url = await listen();
      const answers = [];
      for (const path of ["/5?x=1", "/five", "/missing/a", "/gateway/a", "/guarded/a"])
        answers.push((await fetch(url + path)).status);
      const created = await fetch(`${url}/5/items`, { method: "POST" });
      answers.push(created.status);
      expect(answers).toEqual([200, 400, 404, 502, 500, 500]);
      expect(await created.json()).toEqual({ statusCode: 500, message: "Internal server error" });

      const events = await sent();
      expect(events.http.map((event) => event.route)).toEqual([
        "/api/orders/{id}",
        "/api/orders/{id}",
        "/api/orders/missing/{what}",
        "/api/orders/gateway/{what}",
        "/api/orders/guarded/{what}",
        "/api/orders/{id}/items",
      ]);
      expect(events.exceptions.map((event) => [event.type, event.message, event.route])).toEqual([
        ["BadGatewayException", "upstream", "/api/orders/gateway/{what}"],
        ["Error", "guard", "/api/orders/guarded/{what}"],
        ["RangeError", "no stock", "/api/orders/{id}/items"],
      ]);
      expect(events.exceptions[2]).toMatchObject({
        handled: false,
        method: "POST",
        user: { id: "7" },
        traceId: events.http[5]!.traceId,
      });
    });

    it("sends the errors of handlers when the app has a filter for everything", async () => {
      start();
      const url = await listen((app) =>
        app.useGlobalFilters(new CatchAll(app.get(HttpAdapterHost).httpAdapter)),
      );
      const response = await fetch(`${url}/5/items`, { method: "POST" });
      expect([response.status, await response.json()]).toEqual([503, { mine: true }]);
      expect((await sent()).exceptions.map((event) => event.message)).toEqual(["no stock"]);
    });
  });

it("NestJS without a web server", async () => {
  const app = await NestFactory.createApplicationContext(AppModule, { logger: false });
  await app.close();
});
