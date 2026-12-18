import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

test("the CLI release workflow grants OIDC only to publishing and publishes an artifact", async () => {
  const workflow = await readFile(join(root, ".github/workflows/publish.yml"), "utf8");
  const parsed = parse(workflow);
  assert.equal(parsed.jobs.test.permissions["id-token"], undefined);
  assert.equal(parsed.jobs.publish.permissions["id-token"], "write");
  assert.match(workflow, /workflow_dispatch:/);
  assert.match(workflow, /id-token: write/);
  assert.match(workflow, /needs: test/);
  assert.match(workflow, /npm publish \.\/dist\/\*\.tgz --provenance --access public --ignore-scripts/);
  assert.doesNotMatch(workflow, /NPM_TOKEN/);
  assert.match(workflow, /npm run test:coverage/);
  const actionRefs = workflow.match(/^\s+- uses: .+$/gm);
  assert.ok(actionRefs.length >= 4);
  for (const actionRef of actionRefs) assert.match(actionRef, /@[a-f0-9]{40}$/);
});

test("the test workflow is valid YAML and enforces the coverage suite", async () => {
  const workflow = await readFile(join(root, ".github/workflows/test.yml"), "utf8");
  const parsed = parse(workflow);
  assert.ok(Object.hasOwn(parsed.on, "push"));
  assert.ok(Object.hasOwn(parsed.on, "pull_request"));
  assert.equal(parsed.jobs.test.steps.at(-1).run, "npm run test:coverage");
  for (const step of parsed.jobs.test.steps) {
    if (step.uses) assert.match(step.uses, /@[a-f0-9]{40}$/);
  }
});
