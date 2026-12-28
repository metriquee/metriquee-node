import { readFileSync } from "node:fs";
import { defineConfig } from "tsdown";

const { version } = JSON.parse(readFileSync("package.json", "utf8")) as { version: string };

export default defineConfig({
  entry: ["src/index.ts", "src/express.ts", "src/fastify.ts", "src/nestjs.ts", "src/nextjs.ts"],
  format: ["esm", "cjs"],
  target: "node22.15",
  dts: true,
  sourcemap: true,
  define: { __SDK_VERSION__: JSON.stringify(version) },
});
