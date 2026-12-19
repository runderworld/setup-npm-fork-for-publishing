import test from "node:test";
import assert from "node:assert/strict";
import { parse } from "yaml";
import { createConfig, renderCopilotInstructions, renderPublishWorkflow } from "../lib/templates.js";

const config = createConfig({
  upstream: "upstream/project",
  fork: "runderworld/project",
  npmPackage: "@runderworld/project",
  defaultBranch: "master",
  packageDirectory: "packages/core",
  testScript: "test:ci",
  majorBranches: { 2: "2.x" }
});

const pins = {
  checkout: "a".repeat(40),
  setupNode: "b".repeat(40),
  uploadArtifact: "c".repeat(40),
  downloadArtifact: "d".repeat(40)
};

test("workflow accepts base and release versions and publishes only after tests", () => {
  const workflow = renderPublishWorkflow(config, pins);
  const parsed = parse(workflow);
  assert.deepEqual(Object.keys(parsed.on.workflow_dispatch.inputs), ["base_version", "version"]);
  assert.equal(parsed.on.workflow_dispatch.inputs.base_version.required, true);
  assert.equal(parsed.on.workflow_dispatch.inputs.version.required, true);
  assert.equal(parsed.jobs.test.if, "${{ github.ref == 'refs/heads/master' }}");
  assert.equal(parsed.jobs.publish.if, "${{ github.ref == 'refs/heads/master' }}");
  assert.equal(parsed.jobs.test.permissions["id-token"], undefined);
  assert.equal(parsed.jobs.publish.permissions["id-token"], "write");
  assert.match(workflow, /base_version:/);
  assert.match(workflow, /version:/);
  assert.match(workflow, /npm run "\$TEST_SCRIPT"/);
  assert.match(workflow, /needs: test/);
  assert.match(workflow, /id-token: write/);
  assert.match(workflow, /npm publish \.\/dist\/\*\.tgz --provenance --access public --ignore-scripts/);
  assert.match(workflow, /version must match the requested release version/);
  assert.match(workflow, /copilot\/release-/);
  const actionRefs = workflow.match(/^\s+- uses: .+$/gm);
  assert.ok(actionRefs.length >= 5);
  for (const actionRef of actionRefs) assert.match(actionRef, /@[a-f0-9]{40}$/);
  assert.doesNotMatch(workflow, /NPM_TOKEN/);
});

test("workflow escapes apostrophes in default branch expressions", () => {
  const parsed = parse(renderPublishWorkflow({ ...config, defaultBranch: "release/o'brien" }, pins));
  assert.equal(parsed.jobs.test.if, "${{ github.ref == 'refs/heads/release/o''brien' }}");
  assert.equal(parsed.jobs.publish.if, parsed.jobs.test.if);
});

test("Copilot instructions describe PR releases and prohibit extra placeholders", () => {
  const instructions = renderCopilotInstructions(config);
  assert.match(instructions, /only setup placeholder is exactly `0\.0\.0`/);
  assert.match(instructions, /never publish a placeholder prerelease such as `0\.0\.0-stage`/);
  assert.match(instructions, /Do not publish from the local machine/);
  assert.match(instructions, /@runderworld\/setup-npm-fork-for-publishing@latest release --pr <upstream-pr-number> --source-branch <upstream-branch> --publish-version <new-version>/);
  assert.match(instructions, /guided walkthrough/);
  assert.match(instructions, /prompt for any missing PR, upstream branch or tag, and version values/);
  assert.match(instructions, /--source-tag <tag>/);
  assert.match(instructions, /starts a GitHub Copilot agent task/);
  assert.match(instructions, /release --base-version <base-version> --publish-version <new-version>/);
  assert.match(instructions, /npm trust revoke/);
  assert.match(instructions, /"2": "2\.x"/);
});
