import fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { metriquee } from "../src/fastify.js";
import { setTag, setUser } from "../src/index.js";
import { testApp } from "./app.js";

const { start, sent } = testApp();
const apps: FastifyInstance[] = [];
afterEach(() => Promise.all(apps.splice(0).map((app) => app.close())));

async function create() {
  const app = fastify();
  apps.push(app);
  await app.register(metriquee);
  return app;
}
const listen = (app: FastifyInstance) => app.listen({ port: 0, host: "127.0.0.1" });

describe("Fastify", () => {
  it("sends the route template", async () => {
    start();
    const app = await create();
    app.get("/", async () => "home");
    app.get("/orders/:id(^\\d+$)", async () => "order");
    app.get("/files/*", async () => "file");
    await app.register(
      async (api) => {
        api.get("/items/:item", async () => "item");
      },
      { prefix: "/api/:version" },
    );
    const url = await listen(app);
    for (const path of ["/", "/orders/5?x=1", "/files/a/b", "/api/v1/items/3", "/none"])
      await (await fetch(url + path)).text();
    expect((await sent()).http.map((event) => event.route)).toEqual([
      "/",
      "/orders/{id}",
      "/files/*",
      "/api/{version}/items/{item}",
      null,
    ]);
  });

  it("sends an error with its request and leaves the answer to the app", async () => {
    start();
    const app = await create();
    app.setErrorHandler((error: Error, _request, reply) => reply.code(503).send({ error: error.message }));
    app.post<{ Body: { name: string } }>("/orders/:id", async (request) => {
      setUser({ id: 7 });
      setTag("step", "save");
      throw new RangeError(`no ${request.body.name}`);
    });
    const response = await fetch(`${await listen(app)}/orders/5`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: '{"name":"stock"}',
    });
    expect([response.status, await response.json()]).toEqual([503, { error: "no stock" }]);
    const events = await sent();
    expect(events.exceptions).toHaveLength(1);
    expect(events.exceptions[0]).toMatchObject({
      type: "RangeError",
      message: "no stock",
      handled: false,
      route: "/orders/{id}",
      method: "POST",
      user: { id: "7" },
      tags: { step: "save" },
      traceId: events.http[0]!.traceId,
    });
    expect(events.http[0]).toMatchObject({ statusCode: 503, route: "/orders/{id}" });
  });

  it("does not send errors that answer 4xx", async () => {
    start();
    const app = await create();
    app.get("/status", async () => {
      throw Object.assign(new Error("gone"), { statusCode: 404 });
    });
    app.get("/reply", async (_request, reply) => {
      reply.code(409);
      throw new Error("conflict");
    });
    app.get("/failure", async (_request, reply) => {
      reply.code(502);
      throw new Error("upstream");
    });
    const schema = {
      querystring: { type: "object", required: ["q"], properties: { q: { type: "string" } } },
    };
    app.get("/valid", { schema }, async () => "ok");
    const url = await listen(app);
    const statuses = [];
    for (const path of ["/status", "/reply", "/failure", "/valid"])
      statuses.push((await fetch(url + path)).status);
    expect(statuses).toEqual([404, 409, 502, 400]);
    expect((await sent()).exceptions.map((event) => event.message)).toEqual(["upstream"]);
  });

  it("works without a server and before init", async () => {
    const app = await create();
    app.get("/", async () => {
      throw new Error("x");
    });
    expect((await app.inject("/")).statusCode).toBe(500);
    start();
    expect((await app.inject("/")).statusCode).toBe(500);
    expect((await sent()).exceptions).toMatchObject([{ message: "x", path: null }]);
  });
});
