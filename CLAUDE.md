# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```bash
npm ci
npm run typecheck
npm test                 # vitest; needs ../metriquee/spec, see below
npm run build            # tsdown: dist/ as ESM and CommonJS with types
npm run check:package    # after a build: installs the package into an empty project and runs small apps
npm run format           # prettier; CI runs format:check
npm pack                 # local package check, never published by hand
```

The tests read the fixtures shared by every SDK from `spec/fixtures` of
[metriquee](https://github.com/metriquee/metriquee), checked out next to this repository
(or from `METRIQUEE_SPEC`). The behaviour is specified in that `spec` folder; a rule changes there first.

Releases: push a `v*` tag; CI publishes to npm through Trusted Publishing (no token), see RELEASE.MD.
`version` in package.json stays `0.0.0`.

## Architecture

`@metriquee/node` is a library, not a runnable application. It is written in TypeScript, supports Node.js
22.15 and newer, and is built as both ESM and CommonJS.

**One core, thin integrations.** `src/index.ts` is the public API. `init` resolves the options
(`options.ts`) and starts one `Client` (`client.ts`), which owns everything that collects and sends.
`express.ts`, `fastify.ts`, `nestjs.ts` and `nextjs.ts` only tell it the route template and the errors the
framework answers.

**One state for both copies.** An app can load the ESM and the CommonJS build at once. What they share is in
`state.ts`, under a `Symbol.for` key on `globalThis`: never keep the client or a registry in a module variable.

What is collected:

- **Requests:** `http.ts` listens to Node's HTTP server through `diagnostics_channel`; `scope.ts` keeps the
  route, user and tags of a request; `body.ts`, `multipart.ts` and `decompress.ts` read bodies next to the app.
- **Errors:** `exceptions.ts`. Whether an error is a failure is judged by the answer the client got: 4xx is not
  sent, `captureException` always is. An error object is sent once.
- **Logs:** `log-sources.ts` hooks `console`, pino, winston and Nest; `log-entry.ts` makes the event;
  `log-rules.ts` decides the level and `remote-log-rules.ts` reads the rules from the platform.
- **Metrics and health:** `metrics.ts`, `health.ts`.
- **Traces:** `tracing.ts`, the official OpenTelemetry packages and an OTLP exporter to `/v1/traces`.

What happens to it: `masking.ts` hides sensitive values, `before-send.ts` runs the app's callback, `sender.ts`
queues, batches, retries and pauses, `transport.ts` makes the HTTP request. `exit.ts` sends the last events from
a worker, because only synchronous code runs while a process ends.

## Conventions

- The SDK never throws into the app, never blocks a request and never keeps the process alive. The one exception
  is a malformed connection string, which throws from `init`.
- Its own messages go to stderr through `diagnostics.ts`, never through `console`, which it forwards.
- Its own requests to the platform are neither collected nor traced.
- Nothing sensitive leaves unmasked: new captured data goes through `Masker`.
- The OpenTelemetry 0.x packages have to be of the same release; update them together.
- Tests run against a fake platform (`tests/fake-ingest.ts`) and the real frameworks. What depends on the built
  package, such as mixed ESM and CommonJS, process exit and Next.js, is in `tests/package/check.mjs`.

## Security note

Never put publish credentials in tracked files. Never put the ingest key in an error message or a log line.
