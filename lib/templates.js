import { basename } from "node:path";

export const workflowPath = ".github/workflows/publish-npm-fork.yml";
export const configPath = ".github/npm-fork-publishing.json";
export const instructionsMarker = "<!-- setup-npm-fork-for-publishing -->";

function yamlString(value) {
  return JSON.stringify(value);
}

export function createConfig({ upstream, fork, npmPackage, defaultBranch, packageDirectory, testScript, majorBranches }) {
  return {
    upstream,
    fork,
    npmPackage,
    defaultBranch,
    packageDirectory,
    testScript,
    majorBranches,
    workflow: workflowPath,
    releaseBranchPrefix: "copilot/release-"
  };
}

export function renderPublishWorkflow(config, actionPins) {
  const packageDir = config.packageDirectory === "." ? "." : config.packageDirectory;
  const defaultRef = `refs/heads/${config.defaultBranch}`.replaceAll("'", "''");
  return `name: Publish npm fork

on:
  workflow_dispatch:
    inputs:
      base_version:
        description: Existing upstream version being patched
        required: true
        type: string
      version:
        description: New stable version to publish
        required: true
        type: string

permissions:
  contents: read

jobs:
  test:
    if: \${{ github.ref == '${defaultRef}' }}
    runs-on: ubuntu-latest
    permissions:
      contents: read
    steps:
      - name: Validate requested versions
        env:
          BASE_VERSION: \${{ inputs.base_version }}
          RELEASE_VERSION: \${{ inputs.version }}
        run: |
          node <<'NODE'
          const stable = /^(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)$/;
          const parse = (value) => {
            if (!stable.test(value)) throw new Error(\`Invalid stable version: \${value}\`);
            return value.split('.').map(BigInt);
          };
          const base = parse(process.env.BASE_VERSION);
          const release = parse(process.env.RELEASE_VERSION);
          const comparison = base.findIndex((part, index) => part !== release[index]);
          if (comparison < 0 || base[comparison] > release[comparison]) {
            throw new Error('The release version must be greater than the base version.');
          }
          NODE
      - uses: actions/checkout@${actionPins.checkout}
        with:
          ref: copilot/release-\${{ inputs.version }}
          path: release
          persist-credentials: false
      - uses: actions/setup-node@${actionPins.setupNode}
        with:
          node-version: 24
      - name: Install npm
        run: npm install --global npm@^11.15.0
      - name: Check release branch version
        working-directory: release/${packageDir}
        env:
          RELEASE_VERSION: \${{ inputs.version }}
        run: |
          node -e "const p=require('./package.json'); if (p.version !== process.env.RELEASE_VERSION) { throw new Error('package.json version must match the requested release version'); }"
      - name: Install dependencies and run tests
        working-directory: release/${packageDir}
        env:
          TEST_SCRIPT: ${yamlString(config.testScript)}
        run: |
          if [ -f package-lock.json ]; then npm ci; else npm install; fi
          npm run "$TEST_SCRIPT"
      - name: Set scoped package metadata
        working-directory: release/${packageDir}
        env:
          NPM_PACKAGE: ${yamlString(config.npmPackage)}
          GITHUB_REPOSITORY_URL: ${yamlString(`https://github.com/${config.fork}.git`)}
        run: |
          node <<'NODE'
          const fs = require('node:fs');
          const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
          pkg.name = process.env.NPM_PACKAGE;
          pkg.repository = { type: 'git', url: process.env.GITHUB_REPOSITORY_URL };
          pkg.private = false;
          fs.writeFileSync('package.json', \`\${JSON.stringify(pkg, null, 2)}\\n\`);
          NODE
      - name: Pack package
        working-directory: release/${packageDir}
        run: npm pack --pack-destination "$RUNNER_TEMP"
      - uses: actions/upload-artifact@${actionPins.uploadArtifact}
        with:
          name: npm-package
          path: \${{ runner.temp }}/*.tgz
          if-no-files-found: error
          retention-days: 1

  publish:
    needs: test
    if: \${{ github.ref == '${defaultRef}' }}
    runs-on: ubuntu-latest
    permissions:
      contents: read
      id-token: write
    steps:
      - uses: actions/checkout@${actionPins.checkout}
        with:
          ref: copilot/release-\${{ inputs.version }}
          persist-credentials: false
      - uses: actions/setup-node@${actionPins.setupNode}
        with:
          node-version: 24
          registry-url: https://registry.npmjs.org
      - name: Install npm
        run: npm install --global npm@^11.15.0
      - uses: actions/download-artifact@${actionPins.downloadArtifact}
        with:
          name: npm-package
          path: dist
      - name: Publish with npm provenance
        run: npm publish ./dist/*.tgz --provenance --access public --ignore-scripts
`;
}

export function renderCopilotInstructions(config) {
  const branchMap = JSON.stringify(config.majorBranches, null, 2);
  return `${instructionsMarker}
## Preparing an npm fork release

This repository publishes \`${config.npmPackage}\` from the fork \`${config.fork}\`. Its upstream is \`${config.upstream}\`.

To prepare and publish a release from an upstream pull request, run this from the repository root:

\`\`\`sh
npx --yes @runderworld/setup-npm-fork-for-publishing@latest release --pr <upstream-pr-number> --source-branch <upstream-branch> --publish-version <new-version>
\`\`\`

For a guided walkthrough, run \`npx --yes @runderworld/setup-npm-fork-for-publishing@latest\` and choose **Prepare and publish a release**, or run it with only \`release\` to skip the menu. The CLI will prompt for any missing PR, upstream branch or tag, and version values. For an explicit tag, use \`--source-tag <tag>\` instead of \`--source-branch <branch>\`.

The CLI rebases the PR onto the selected upstream branch or tag, sets the package version, pushes \`copilot/release-<new-version>\` to the fork, then asks before dispatching the publish workflow. Do not publish from the local machine. The workflow tests and publishes the scoped package after checks pass. If a PR's merge commit is already in the selected source, the CLI uses that source without replaying the PR commits. If rebasing conflicts, the CLI starts a GitHub Copilot agent task on \`copilot/backport-<new-version>\`. Review and merge the agent's pull request, then rerun the same command to finalize and publish; the CLI does not publish before that merge.

For an already prepared release branch, the CLI also accepts \`release --base-version <base-version> --publish-version <new-version>\`.

The only setup placeholder is exactly \`0.0.0\`; never publish a placeholder prerelease such as \`0.0.0-stage\` or any additional placeholder version. Setup configures Trusted Publishing immediately. npm requires its first successful OIDC publish within two days; if the first real release is delayed beyond that, the expired publisher must be revoked and recreated before release.

To renew an expired publisher, run \`npm trust list ${config.npmPackage}\`, revoke its expired ID with \`npm trust revoke ${config.npmPackage} --id <trust-id>\`, then run \`npx --yes @runderworld/setup-npm-fork-for-publishing@latest trust\`. The existing \`0.0.0\` package is reused.

Configured upstream branch map (major version to branch):
\`\`\`json
${branchMap}
\`\`\`
`;
}
