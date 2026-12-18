# `@runderworld/setup-npm-fork-for-publishing`

An interactive CLI for preparing a GitHub fork to publish a scoped npm package with GitHub Actions Trusted Publishing.

## Requirements

- Node.js 22.14 or newer and npm 11.15 or newer
- GitHub CLI (`gh`) authenticated with permission to fork, clone, and push to the destination repository
- An npm account able to publish under the chosen scope

## Set up a fork

Run:

```sh
npx @runderworld/setup-npm-fork-for-publishing
```

The setup prompts for the upstream repository, fork owner/name, scoped npm package name, package directory, upstream branch map, and local clone directory. It creates or uses the fork, adds an upstream remote, writes a dispatchable publish workflow and Copilot instructions, commits and pushes those files, then publishes **exactly one** placeholder version: `0.0.0`. It never publishes a placeholder prerelease such as `0.0.0-stage` or another placeholder version. Trusted Publisher is configured immediately after the placeholder is available.

npm requires a new Trusted Publisher to complete its first successful OIDC publish within two days. If the first real release is later than that, revoke the expired publisher and recreate it; the package already exists at `0.0.0`, so the npm helper skips republishing the placeholder:

```sh
npm trust list @your-scope/your-package
npm trust revoke @your-scope/your-package --id <expired-trust-id>
npx @runderworld/setup-npm-fork-for-publishing trust
```

The `trust` command uses the selected fork's saved configuration and will reuse the existing `0.0.0` package. After it succeeds, trigger the real release within the new 48-hour validation window.

## Publish a prepared patch

Use Copilot or another coding workflow to create and push a branch named `copilot/release-<version>` from the appropriate upstream branch. Set the package's version on that branch to the requested release version, then run this from the fork:

```sh
npx @runderworld/setup-npm-fork-for-publishing release \
  --base-version 2.3.3 \
  --publish-version 2.3.4
```

The release command verifies the pushed branch and package version, configures npm Trusted Publishing for the exact generated workflow when needed, dispatches the workflow, and waits for its result. The workflow runs package tests without OIDC permission, then publishes the packed artifact with provenance only after the tests pass.

The npm package name and repository metadata are rewritten in the packed release artifact; the upstream source package is not renamed in the fork. Publishing uses the npm scope and GitHub fork selected during setup.

## Security and behavior

- All GitHub and npm commands are started without a shell; user values are passed as separate arguments.
- The test job does not receive `id-token: write`. Only the separate publish job can request npm's OIDC token.
- The publish job publishes the already packed artifact with `--ignore-scripts`, so package lifecycle scripts cannot run with publishing permission.
- The generated workflow requires a stable release version greater than the base version and verifies that the release branch's package version matches.
- Workflow actions are pinned to immutable commit SHAs.

## Tests

Run `npm ci` followed by `npm run test:coverage`. The suite covers validation and template rendering, YAML parsing, mocked end-to-end fork/release/trust commands, and enforces minimum line, function, and branch coverage.
