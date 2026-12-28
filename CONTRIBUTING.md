# Contributing

Thanks for helping. This file is short on purpose.

## Before you start

- **Bugs and ideas:** open an issue first for anything bigger than a small fix, so we can agree on the
  approach before you spend time on it.
- **Security problems:** never in a public issue. See [SECURITY.md](SECURITY.md).

The SDK is licensed under [Apache-2.0](LICENSE); by opening a pull request you agree that your
contribution is licensed the same way (section 5 of the license).

## Development

The package supports **Node.js 22.15 and newer**; working on it needs 22.18 or newer (the build tool's
minimum). [CLAUDE.md](CLAUDE.md) describes the architecture.

How a Metriquee SDK behaves is written in the
[SDK specification](https://github.com/metriquee/metriquee/tree/main/spec), and its fixtures are part of
the tests here. Clone that repository next to this one:

```bash
git clone https://github.com/metriquee/metriquee
git clone https://github.com/metriquee/metriquee-node
cd metriquee-node
npm ci
npm test
npm run typecheck
npm run format
```

To try a change in a real app, run `npm pack` and install the `.tgz` file in the app.

## Pull requests

- CI (`.github/workflows/ci.yml`: types, format, tests, test pack) must be green.
- One topic per pull request, with a short description of what changes and why.
- Add or update tests for behaviour you change, and the [README](README.md) when an option, a default or
  a behaviour changes.
- A rule of the specification changes there first, with its fixture, and then in every SDK.
- Keep the public API small: only what the entry points in `package.json` export is public.
- Nothing sensitive may leave the app unmasked: new captured data goes through the existing masking.

## Releases and changelog

Releases are published by CI from a `v*` tag. There is no `CHANGELOG` file: each GitHub release gets notes
generated from the merged pull requests, so a clear pull request title is the changelog entry.
