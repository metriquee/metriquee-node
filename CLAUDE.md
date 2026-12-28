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

## Architecture

`@metriquee/node` is a library, not a runnable application. It is written in TypeScript, supports Node.js
22.15 and newer, and is built as both ESM and CommonJS.

## Security note

Never put publish credentials in tracked files. Never put the ingest key in an error message or a log line.
