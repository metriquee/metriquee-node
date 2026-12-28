# Releasing @metriquee/node

Releases are published by CI only, and no npm token exists: npm trusts the `publish.yml` workflow of this
repository (Trusted Publishing). The very first version is the exception, see below.

1. Make sure `main` is green and holds everything for the release.
2. Tag the commit with the version and push the tag:

   ```bash
   git tag v1.1.0
   git push origin v1.1.0
   ```

   A tag with a suffix (`v1.1.0-beta.1`) publishes a prerelease under the npm dist-tag `next`.

3. `.github/workflows/publish.yml` runs the tests, builds and checks the package with the tag as the version,
   publishes it to npm and creates the GitHub release with the `.tgz` attached. There is no approval step:
   pushing the tag is the release.

`version` in `package.json` stays `0.0.0`: the tag is the only source of the version.

Every pull request runs `.github/workflows/ci.yml`: types, format, tests, and a test package kept as a workflow
artifact for a week, never published.

## Once, before the first release

A trusted publisher is set in the settings of a package, so the package has to exist first:

1. Create the organization `metriquee` on npmjs.com (free for public packages).
2. Publish a first prerelease by hand, signed in with `npm login`:

   ```bash
   npm ci
   npm version 0.1.0-beta.0 --no-git-tag-version
   npm publish --access public --tag next
   git checkout package.json package-lock.json
   ```

3. On npmjs.com, in the package's **Settings**, add a trusted publisher: GitHub Actions, repository
   `metriquee/metriquee-node`, workflow file `publish.yml`, no environment. The names are case-sensitive.

Renaming the workflow file or adding an environment needs the same change there first.

## Check the package locally

```bash
npm run build
npm run check:package
npm pack
```
