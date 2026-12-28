// Builds this app, serves it with `next start` and sends the requests that check.mjs looks for.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createRequire } from "node:module";

const next = createRequire(import.meta.url).resolve("next/dist/bin/next");
const env = { ...process.env, NEXT_TELEMETRY_DISABLED: "1" };
const [code] = await once(spawn(process.execPath, [next, "build"], { env, stdio: "inherit" }), "close");
if (code !== 0) process.exit(1);

const server = spawn(process.execPath, [next, "start", "-p", "0"], {
  env,
  stdio: ["ignore", "pipe", "inherit"],
});
let output = "";
for await (const chunk of server.stdout) {
  output += chunk;
  if (output.includes("Ready in")) break;
}
const [url] = /http:\/\/localhost:\d+/.exec(output);

const get = async (path) => (await fetch(url + path)).text();

try {
  // Next prints "Ready" before `register` has run and holds the first request until then.
  await get("/api/control/ready");
  const paths = ["/", "/api/orders/5?x=1", "/api/orders/handled", "/api/orders/bad", "/api/edge/1"];
  paths.push("/shop/a/b", "/shop/none", "/shop/bad", "/old/bad", "/api/old/3", "/api/old/bad", "/nowhere");
  for (const path of paths) await get(path);
  await get("/api/control/close");
} finally {
  server.kill();
}
