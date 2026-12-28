import type { RequestListener } from "node:http";
import express5 from "express";
// @ts-expect-error: the types of Express 4 are not installed; what is used here is the same.
import express4 from "express4";
import { describe, expect, it } from "vitest";
import { metriquee, metriqueeErrorHandler } from "../src/express.js";
import { captureException, setUser } from "../src/index.js";
import { testApp } from "./app.js";

const { start, serve, sent } = testApp();

/** The routes of the events for `paths`, in the same order. */
async function routes(app: RequestListener, ...paths: string[]) {
  const url = await serve(app);
  for (const path of paths) await (await fetch(url + path)).text();
  return (await sent()).http.map((event) => event.route);
}

const versions = { "Express 5": express5, "Express 4": express4 as typeof express5 };

for (const [name, express] of Object.entries(versions))
  describe(name, () => {
    it("sends the route template", async () => {
      start();
      const app = express();
      app.use(metriquee());
      app.use(express.json());
      app.get("/", (_, res) => void res.send("home"));
      app.get("/orders/:id", (_, res) => void res.send("order"));
      const api = express.Router();
      api.get("/", (_, res) => void res.send("api"));
      api.get("/items/:item/parts/:part", (_, res) => void res.send("part"));
      app.use("/api/v1", api);
      expect(await routes(app, "/", "/orders/5?x=1", "/api/v1", "/api/v1/items/a/parts/b", "/none")).toEqual([
        "/",
        "/orders/{id}",
        "/api/v1",
        "/api/v1/items/{item}/parts/{part}",
        null,
      ]);
    });

    it("sends an error with its request and leaves the answer to the app", async () => {
      start();
      const app = express();
      app.use(metriquee());
      const api = express.Router();
      api.post("/orders/:id", express.json(), async (req, _res, next) => {
        setUser({ id: 7 });
        await Promise.resolve();
        next(new RangeError(`no ${req.body.name}`));
      });
      app.use("/api", api);
      app.use(metriqueeErrorHandler());
      app.use(((error, _req, res, _next) => {
        res.status(503).json({ error: error.message });
      }) as express5.ErrorRequestHandler);
      const url = await serve(app);
      const response = await fetch(`${url}/api/orders/5`, {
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
        route: "/api/orders/{id}",
        path: "/api/orders/5",
        method: "POST",
        user: { id: "7" },
        traceId: events.http[0]!.traceId,
      });
      expect(events.http[0]).toMatchObject({ statusCode: 503, route: "/api/orders/{id}" });
    });

    it("does not send errors that the app answers with 4xx, or that were sent already", async () => {
      start();
      const app = express();
      app.use(metriquee());
      app.use(express.json());
      app.get("/missing", (_req, _res, next) => next(Object.assign(new Error("gone"), { status: 404 })));
      app.get("/twice", (_req, _res, next) => {
        const error = new Error("once");
        captureException(error);
        next(error);
      });
      class NotFound extends Error {}
      app.get("/mapped", () => {
        throw new NotFound("no such order");
      });
      app.get("/hidden", (_req, _res, next) => next(Object.assign(new Error("upstream"), { status: 404 })));
      app.use(metriqueeErrorHandler());
      app.use(((error, req, res, next) => {
        if (error instanceof NotFound) res.status(404).end();
        else if (req.path === "/hidden") res.status(502).end();
        else next(error);
      }) as express5.ErrorRequestHandler);
      const url = await serve(app);
      await fetch(`${url}/missing`);
      for (const path of ["/twice", "/mapped", "/hidden"]) await fetch(url + path);
      await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: "{broken" });
      const events = await sent();
      expect(events.exceptions.map((e) => [e.message, e.handled])).toEqual([
        ["once", true],
        ["upstream", false],
      ]);
      expect(events.http.map((e) => e.statusCode)).toEqual([404, 500, 404, 502, 400]);
    });

    it("does nothing before init", async () => {
      const app = express();
      app.use(metriquee());
      app.get("/", (_, res) => void res.send("ok"));
      app.use(metriqueeErrorHandler());
      expect(await (await fetch(await serve(app))).text()).toBe("ok");
    });
  });

describe("mounted routers with parameters", () => {
  const app = (express: typeof express5) => {
    const app = express();
    app.use(metriquee());
    const items = express.Router({ mergeParams: true });
    items.get("/:item", (_, res) => void res.send("item"));
    const shop = express.Router({ mergeParams: true });
    shop.use("/items", items);
    // A router that does not answer, on a prefix of the next one.
    app.use("/shops", express.Router());
    app.use("/shops/:shop", (_req, _res, next) => next());
    app.use("/shops/:shop", shop);
    return app;
  };

  it("have the parameters in the template since Express 5.3", async () => {
    start();
    expect(await routes(app(express5), "/shops/12/items/3")).toEqual(["/shops/{shop}/items/{item}"]);
  });

  it("have the value from the URL in Express 4", async () => {
    start();
    expect(await routes(app(versions["Express 4"]), "/shops/a:b/items/3")).toEqual([
      "/shops/a:b/items/{item}",
    ]);
  });
});

it("several paths, sub-apps and regular expressions", async () => {
  start();
  const app = express5();
  app.use(metriquee());
  app.get(["/one/:a", "/two/:b"], (_, res) => void res.send("ok"));
  app.get(/^\/re-\d+$/, (_, res) => void res.send("ok"));
  const sub = express5();
  sub.use(metriquee());
  sub.get("/x/:id", (_, res) => void res.send("ok"));
  app.use(["/sub", "/other/:tenant"], sub);
  expect(await routes(app, "/two/2", "/re-5", "/sub/x/1", "/other/t/x/1")).toEqual([
    "/two/{b}",
    null,
    "/sub/x/{id}",
    "/other/{tenant}/x/{id}",
  ]);
});
