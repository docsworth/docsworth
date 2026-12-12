# Releasing

A release is a `v<major>.<minor>.<patch>` tag on `main`. `.github/workflows/release.yml`
publishes `@docsworth/cli` to npm with provenance, and attaches the tarball and its SBOM
to a GitHub release.

## Before tagging

1. Bump the version in `package.json` (and the lockfile), `PACKAGE_VERSION` in
   `src/core/version.ts`, `plugin/.claude-plugin/plugin.json` and
   `.claude-plugin/marketplace.json`, and in `server.json` its own `version` and its npm
   package's. Bump `PLUGIN_PACKAGE` in `plugin/scripts/docsworth-cli.mjs` too: the plugin runs
   exactly this version, since Anthropic's plugin directory refuses a range. If the version
   leaves the range in `PUBLISHED_PACKAGE` (`src/core/version.ts`), move the range too:
   `docsworth init --ci` fetches it.
2. Write the release notes, `docs/release-notes/v<version>.md`.
3. Run the guard. It prints `v<version> can be released as …`, or a `REFUSED` line for
   each disagreement:

   ```bash
   npx tsx scripts/release-guard.ts v<version>
   ```

4. Merge to `main`, then push the tag, and approve the publish straight away. Until npm
   serves the version, a plugin installed from this repository's marketplace and updated
   from `main` can't start its server: it runs exactly the version `main` names.

## What the workflow checks

- **Before anything is installed**, with Node alone: the tag is on `main`, is a plain
  release version, and matches `package.json`; the package is `@docsworth/cli`; the
  release notes exist. Then the release guard.
- **`verify`** has read access only. It runs the suite and the production-dependency
  audit, packs exactly one tarball, checks that tarball's own manifest, and installs it as
  a customer would.
- **`publish`** holds the release rights and the npm token, and runs no install or
  project code. It re-checks that the tarball is the bytes `verify` checked, then runs
  `npm publish --ignore-scripts --provenance`.
- **Both can run again** after a partial release. A version already on npm is left alone
  if it's this very tarball, and refused otherwise. An existing GitHub release has its
  assets replaced.

## The MCP registry listing

`server.json` lists the MCP server on the
[MCP registry](https://registry.modelcontextprotocol.io) as `io.github.docsworth/docsworth`,
run with `npx` from this npm package. The registry accepts a listing only when the npm
version it names has the same name as `mcpName` in its `package.json`, so the guard holds
`server.json`'s name and versions to `package.json`'s, in the repository and in the packed
tarball. 0.3.1 and earlier have no `mcpName`; 0.3.2 is the first version listed.

Publishing it is separate from the npm release, after it, with the registry's
`mcp-publisher` (`validate`, then `publish`). Only an owner of the `docsworth` GitHub org
may publish under `io.github.docsworth/`, and the registry's device-flow GitHub login can't
publish under an organization: sign in with a classic token with `read:org`, or from GitHub
Actions with OIDC (the registry's
[authentication docs](https://github.com/modelcontextprotocol/registry/blob/main/docs/modelcontextprotocol-io/authentication.mdx)).

Each release lists its own version. Once npm serves it, from a checkout of the tag, signed
in to `gh` as an org owner whose token has `read:org` (`gh auth status` lists the scopes):

```bash
mcp-publisher login github --token "$(gh auth token)"
mcp-publisher validate
mcp-publisher publish
mcp-publisher logout
```

`mcp-publisher` takes the token as an argument, so it's in the process list while `login`
runs. `logout` removes the registry credential `login` saved. The listing reads back at
`https://registry.modelcontextprotocol.io/v0.1/servers/io.github.docsworth%2Fdocsworth/versions/latest`.

## Repository setup, once

A tag runs the workflow file of the commit it points at, so a check in that file can't
stop a tag whose workflow was edited. These can:

- the npm org `docsworth`, and a publish-only granular token for `@docsworth/cli`, stored
  as the `NPM_TOKEN` secret of the `release` environment
- required reviewers on the `release` environment, so a person approves every publish
- a tag ruleset on `v*`, so only maintainers create release tags

npm checks provenance against `package.json`'s `repository`, so it must name this repo.

## Docsworth pro

Pro is released from its own repository. It pins the exact CLI version it was built for,
and the CLI refuses a pro built for another `HOST_API`. A release that changes the
contract in `src/core/host.ts` raises `HOST_API`, and pro releases against it.
