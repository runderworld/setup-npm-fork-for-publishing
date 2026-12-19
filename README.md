# `@runderworld/setup-npm-fork-for-publishing`

An interactive CLI for preparing a GitHub fork to publish a scoped npm package with GitHub Actions Trusted Publishing.

See [CHANGELOG.md](CHANGELOG.md) for the history of all published versions.

## Requirements

- Node.js 22.14 or newer and npm 11.15 or newer
- GitHub CLI (`gh`) authenticated with permission to fork, clone, and push to the destination repository
- An npm account able to publish under the chosen scope
- GitHub CLI 2.80.0 or newer (required only to launch Copilot automatically when an upstream PR conflicts with the selected release branch)

## Set up a fork

Run:

```sh
npx @runderworld/setup-npm-fork-for-publishing
```

The CLI starts with a command menu for preparing a release, setting up a fork, or renewing Trusted Publishing. Choose **Set up a fork** to configure the upstream repository, fork, npm package, and local clone. It creates or uses the fork, adds an upstream remote, writes a dispatchable publish workflow and Copilot instructions, commits and pushes those files, then publishes **exactly one** placeholder version: `0.0.0`. It never publishes a placeholder prerelease such as `0.0.0-stage` or another placeholder version. Trusted Publisher is configured immediately after the placeholder is available. You can also launch setup directly with `npx @runderworld/setup-npm-fork-for-publishing setup`.

npm requires a new Trusted Publisher to complete its first successful OIDC publish within two days. If the first real release is later than that, revoke the expired publisher and recreate it; the package already exists at `0.0.0`, so the npm helper skips republishing the placeholder:

```sh
npm trust list @your-scope/your-package
npm trust revoke @your-scope/your-package --id <expired-trust-id>
npx @runderworld/setup-npm-fork-for-publishing trust
```

The `trust` command uses the selected fork's saved configuration and will reuse the existing `0.0.0` package. After it succeeds, trigger the real release within the new 48-hour validation window.

## Publish a patch from an upstream pull request

From the configured fork's repository root, provide the upstream PR number, the upstream branch to rebase it onto, and the version to publish:

```sh
npx @runderworld/setup-npm-fork-for-publishing release \
  --pr 2 \
  --source-branch 2.x \
  --publish-version 2.3.4
```

For an interactive walkthrough, run `npx @runderworld/setup-npm-fork-for-publishing`, choose **Prepare and publish a release**, and answer the PR, source branch or tag, and version prompts. Running `npx @runderworld/setup-npm-fork-for-publishing release` starts the same guided flow without the menu. For an older release tag, use `--source-tag v4.0.4` instead of `--source-branch`.

The CLI fetches the PR from the configured upstream repository, rebases its commits onto the selected upstream branch or tag, reads its base version, sets the package version, commits and pushes `copilot/release-<version>` to the fork, then asks before dispatching the publish workflow. The workflow runs package tests without OIDC permission, then publishes the packed artifact with provenance only after the tests pass. If the PR's merge commit is already present in the selected source, the CLI uses it as-is rather than replaying the PR commits. The upstream branch or tag must exist and its package version must be lower than the version being published; fork-only refs cannot currently be used as the source.

If rebasing conflicts, the CLI creates `copilot/backport-<version>` in the fork and launches a GitHub Copilot agent task to implement and test the backport in a pull request against that branch. Review and merge the agent's PR, then rerun the same release command; it uses the merged result to create `copilot/release-<version>` and asks before dispatching publication. No release is published before you merge the reviewed agent PR. For a release branch prepared by another workflow, the older form remains available:

```sh
npx @runderworld/setup-npm-fork-for-publishing release \
  --base-version 2.3.3 \
  --publish-version 2.3.4
```

The npm package name and repository metadata are rewritten in the packed release artifact; the upstream source package is not renamed in the fork. Publishing uses the npm scope and GitHub fork selected during setup.

## Security and behavior

- All GitHub and npm commands are started without a shell; user values are passed as separate arguments.
- The test job does not receive `id-token: write`. Only the separate publish job can request npm's OIDC token.
- The publish job publishes the already packed artifact with `--ignore-scripts`, so package lifecycle scripts cannot run with publishing permission.
- The generated workflow requires a stable release version greater than the base version and verifies that the release branch's package version matches.
- Workflow actions are pinned to immutable commit SHAs.

## Tests

Run `npm ci` followed by `npm run test:coverage`. The suite covers validation and template rendering, YAML parsing, mocked end-to-end fork/release/trust commands, and enforces minimum line, function, and branch coverage.
