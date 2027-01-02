# Releasing

A release is a `v<major>.<minor>.<patch>` tag on `main`. `.github/workflows/release.yml`
publishes `@docsworth/cli` to npm with provenance, attaches the tarball and its SBOM to a
GitHub release, and lists the release on the MCP registry.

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
- **`verify`** has read access only. It runs the production-dependency audit, packs
  exactly one tarball, checks that tarball's own manifest, and installs it as a customer
  would.
- **`test`**, once `verify` has passed, runs `npm test`'s suites as CI does: core in three
  parts, then web and pro, each on a runner of its own, with read access only. All of them
  on one runner took the timing tests past their bounds (the 0.9.0 release's `verify` failed
  twice on a commit CI had passed). A suite that fails can be re-run alone with "Re-run failed
  jobs", and `publish` then waits for it.
- **`publish`**, once both have passed, holds the release rights, and runs no install or
  project code. It re-checks that the tarball is the bytes `verify` checked, then runs
  `npm publish --ignore-scripts --provenance`, signed in through GitHub Actions' OIDC (npm's
  [trusted publishing](https://docs.npmjs.com/trusted-publishers)), so no npm token is stored. Last, it lists the release on the MCP
  registry, signed in through GitHub Actions' OIDC (below).
- **Both can run again** after a partial release. A version already on npm is left alone
  if it's this very tarball, and refused otherwise. An existing GitHub release has its
  assets replaced. A version the MCP registry lists already isn't published to it again.

## The MCP registry listing

`server.json` lists the MCP server on the
[MCP registry](https://registry.modelcontextprotocol.io) as `io.github.docsworth/docsworth`,
run with `npx` from this npm package. The registry accepts a listing only when the npm
version it names has the same name as `mcpName` in its `package.json`, so the guard holds
`server.json`'s name and versions to `package.json`'s, in the repository and in the packed
tarball. 0.3.1 and earlier have no `mcpName`; 0.3.2 is the first version listed.

The workflow lists each release itself, in `publish`'s last two steps, once npm has the
version and the GitHub release exists. It signs in to the registry with GitHub Actions' OIDC
(`mcp-publisher login github-oidc`; the registry's
[authentication docs](https://github.com/modelcontextprotocol/registry/blob/main/docs/modelcontextprotocol-io/authentication.mdx)):
the token GitHub gives the job names the repository's owner, and the registry lets it publish
under `io.github.<owner>/`, here `io.github.docsworth/`. No person signs in, and no token or
org role is needed. The two steps:

- **Install `mcp-publisher`** from the registry's own GitHub release, pinned by its version
  and the sha256 of `mcp-publisher_linux_amd64.tar.gz`, checked before it's unpacked. To move
  the pin, change both: the release page lists each asset's digest, and its
  `registry_<version>_checksums.txt` gives the same sum.
- **List the release.** It checks that `server.json` names this release, then runs
  `login github-oidc`, `validate` and `publish`. The registry takes a version only once npm
  serves it, which can be minutes after the npm publish, so a refused try is tried again,
  each wait longer than the last, for about nine minutes in all, and then the job fails. Each
  try signs in again: the registry's token lasts five minutes. Last, it reads the listing
  back at
  `https://registry.modelcontextprotocol.io/v0.1/servers/io.github.docsworth%2Fdocsworth/versions/latest`,
  and fails unless its `server.version` is the tag's version, it's `server.json` field for
  field, with nothing added (but a false or empty field, which the registry leaves out), and
  it's `isLatest`. A listing of this version made some other way, which could install another
  npm release or start it otherwise, fails here.

A version the registry lists already isn't published again, so a listing that failed is put
right by re-running the failed `publish` job: the npm and GitHub release steps find their work
done, and the environment's reviewer approves it again. That works for seven days, while the
tarball `verify` uploaded is kept: `publish` downloads it first. There's no `workflow_dispatch`
input to list a tag released already. A re-run does that, for the same tag, commit and
approval. A dispatch would run from whatever branch it was started on, with that branch's
`server.json` and workflow, so the checks that hold a tag to `main` would have to be written
again for it.

### By hand, when the workflow can't

If the registry refuses the workflow's sign-in, or the run is more than seven days old, an
owner of the `docsworth` GitHub org lists the release. Only an org owner may publish under
`io.github.docsworth/` this way, and the registry's device-flow GitHub login can't publish
under an organization. Once npm serves the version, from a checkout of the tag, sign in
with an org owner's classic token (`ghp_`) with the `read:org` scope; one that expires in a
week, deleted afterwards, is enough. The registry refuses `gh`'s own token (`gho_`), as it did
at 0.7.0, and the device flow (`login github` without `--token`) signs in without the org
role, so it may publish only under the account's own name. Run this in a terminal, which
prompts for the token without showing it or putting it in the shell's history:

```bash
( set +ex; trap 'mcp-publisher logout' EXIT; trap 'exit 130' INT TERM HUP; printf 'Classic token (read:org): '; read -rs T && echo && mcp-publisher login github --token "$T" && mcp-publisher validate && mcp-publisher publish )
```

`mcp-publisher` takes the token as an argument, so it's in the process list while `login`
runs. The subshell turns off `set -x`, so a trace doesn't print the token, and `set -e`. Its
exit trap runs `logout` however it ends, a failed step or Ctrl-C included (zsh runs an exit
trap on an interrupt only through the `exit 130`), which removes the registry credential
`login` saved in `~/.config/mcp-publisher/`. The token goes with the subshell. The listing
reads back at
`https://registry.modelcontextprotocol.io/v0.1/servers/io.github.docsworth%2Fdocsworth/versions/latest`.

## The Mac app

A release's Mac app is made by hand, on a Mac with Apple silicon that has the keys, once npm serves the version.
It doesn't hold up the npm release: until it's out, installed apps stay on the version they have.

From a clean checkout of the public repository at the tag:

```bash
node packages/desktop/scripts/release.mjs <version>
```

It refuses unless the checkout is the public tag with nothing changed, npm serves the very tarball the GitHub
release holds, and the version is above the one installed apps are offered. Then it builds the app from that
tarball, signs it, has Apple check it and its disk image (minutes each), checks both as macOS will when someone
opens them, and signs the feed. It publishes nothing. It ends with the three commands that do, the feed last,
since the feed is what offers the version to people.

- **Try it first,** on a Mac without Docsworth or in a new user account: download the disk image, open it, drag
  the app to Applications, and join a team or pick a folder.
- **After the feed is up,** an app of the version before should offer the new one (**Docsworth > Check for
  Updates…**).
- **To take a version back,** put the feed that's on the release before it over the one on `desktop-feed`. Those
  who have the bad one keep it until a higher version is out.
- `--trial` does all of it from any checkout, for looking at. `--rehearse` needs no key, and only the Mac that
  ran it opens the result.

### Its keys, once

All three stay in that Mac's keychain, which asks before a program first uses one.

1. **The certificate:** a *Developer ID Application* certificate of RA Labs', made by its Account Holder
   (Xcode > Settings > Accounts > Manage Certificates).
2. **The notary service's key:** an App Store Connect API key (Users and Access > Integrations), saved with

   ```bash
   xcrun notarytool store-credentials docsworth-notary
   ```

   which asks for the key file, its id and the issuer's.
3. **The key that signs updates.** Every download trusts it for good, so make it once:

   ```bash
   packages/desktop/.build/artifacts/sparkle/Sparkle/bin/generate_keys --account docsworth
   ```

   The public key it shows is `updateKey` in `packages/desktop/scripts/release.json`. Keep a copy of the private
   one off the Mac (`generate_keys --account docsworth -x <file>` writes it out), and delete that file here.

Then check that losing that last key would strand nobody: an app with one update key takes another from an image
that has only the certificate and Apple's word. It makes both keys itself, and takes some minutes, most of them
Apple's:

```bash
DOCSWORTH_SIGN_AS="Developer ID Application: RA LABS LLC (5CTKK429FU)" DOCSWORTH_NOTARY_PROFILE=docsworth-notary npx vitest run --root packages/desktop -t "takes a new update key"
```

**The Node inside** is pinned in `packages/desktop/scripts/node-pin.json`. `node-pin.yml` fails on a Monday when
it misses a security fix, and only an app release brings the fix to people.

## Repository setup, once

A tag runs the workflow file of the commit it points at, so a check in that file can't
stop a tag whose workflow was edited. These can:

- the npm org `docsworth`, and a trusted publisher for `@docsworth/cli` (below)
- required reviewers on the `release` environment, so a person approves every publish
- a tag ruleset on `v*`, so only maintainers create release tags

**The trusted publisher** is on npm, in the package's Settings: GitHub Actions, organization
`docsworth`, repository `docsworth`, workflow filename `release.yml`, environment `release`,
with direct `npm publish` allowed (npm allows only `npm stage publish` unless told). npm doesn't
check any of it when it's saved. A new one lapses unless it publishes within two days, so make
it on the day of a release. Once it has published, set the package's publishing access to "Require two-factor authentication and disallow
tokens", and revoke any token that could publish it.

If npm refuses the sign-in, `publish` fails with `ENEEDAUTH` and nothing is published. The
`npm verbose oidc` lines above it say why. If the sign-in worked and npm refused the publish
itself, check that the publisher allows direct `npm publish`. Put it right on npm, then "Re-run
failed jobs": the tag stays as it is. Re-run them, here or after a failed test, as the account
that pushed the tag: whoever starts a run can't approve its publish.

The MCP registry needs nothing set up: it trusts GitHub's OIDC token for its repository's
owner, whatever the repository, workflow or environment. So a workflow in any repository of
the `docsworth` org, run with `id-token: write`, can publish under `io.github.docsworth/`, and
the `release` environment's reviewer gates only this one. Keep write access to the org's
repositories to the people who may list a release.

npm checks provenance against `package.json`'s `repository`, so it must name this repo.

## Docsworth pro

Pro is released from its own repository. It pins the exact CLI version it was built for,
and the CLI refuses a pro built for another `HOST_API`. A release that changes the
contract in `src/core/host.ts` raises `HOST_API`, and pro releases against it.
