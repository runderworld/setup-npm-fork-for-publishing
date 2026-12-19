# Changelog

Published versions of `@runderworld/setup-npm-fork-for-publishing`, newest first.

## 0.3.0 - 2026-12-18

- Added support for preparing and backporting PR releases from upstream tags in the guided flow and with `--source-tag`.
- Fixed preparation of merged upstream PRs when the target branch has advanced since the merge, and verify that the merge commit remains on the selected branch.
- Fixed backporting merged PRs when their original target branch has advanced or been deleted.

## 0.2.1 - 2026-12-18

- Fixed GitHub Actions syntax for default-branch checks in newly generated publishing workflows.

## 0.2.0 - 2026-12-18

- Added a no-argument command menu for release preparation, fork setup, and Trusted Publisher renewal.
- Added guided prompts for the upstream pull request, source branch, and publish version.
- On rebase conflicts, automatically starts a GitHub Copilot task against a dedicated fork branch. Review and merge its pull request, then rerun the release command to finalize; publication remains behind that review gate.

## 0.1.0 - 2026-12-18

- Added PR-based release preparation with `--pr`, `--source-branch`, and `--publish-version`.
- Rebases upstream PR changes onto the selected branch, recognizes PRs already merged there, and prepares the versioned release branch.
- Added an agent-ready conflict worktree and resume flow for backports that need judgment.

## 0.0.2 - 2026-12-18

- Renamed the release target option to `--publish-version`, retaining `--base-version` for the source package version.
- Added stable-version validation and documented the release workflow.

## 0.0.1 - 2026-12-18

- First stable CLI release for setting up a GitHub fork for scoped npm publishing.
- Generates the publishing workflow and Copilot instructions, publishes the single `0.0.0` setup placeholder, and configures npm Trusted Publishing.
- Adds a test-before-publish GitHub Actions workflow with npm provenance.

## 0.0.0 - 2026-12-18

- Reserved package version used as the sole npm placeholder when establishing Trusted Publishing.

## 0.0.0-stage - 2026-12-18

- Historical prerelease artifact from the initial publisher setup. Superseded by `0.0.0`; prerelease placeholders are not part of the supported setup flow.
