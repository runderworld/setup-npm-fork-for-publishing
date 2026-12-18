import test from "node:test";
import assert from "node:assert/strict";
import {
  compareVersions,
  normalizePackageDirectory,
  parseMajorBranchMap,
  parseStableVersion,
  selectTestScript,
  validatePackageName,
  validateRepoSlug
} from "../lib/validation.js";

test("compares stable versions numerically and rejects prereleases", () => {
  assert.equal(compareVersions("2.10.0", "2.9.9"), 1);
  assert.equal(compareVersions("4.0.8", "4.0.8"), 0);
  assert.throws(() => parseStableVersion("1.2.3-rc.1"), /stable semantic version/);
});

test("validates npm names, GitHub slugs, and relative package paths", () => {
  assert.equal(validatePackageName("@runderworld/picomatch"), "@runderworld/picomatch");
  assert.throws(() => validatePackageName("@scope/UPPER"), /Invalid npm package name/);
  assert.equal(validateRepoSlug("runderworld/picomatch"), "runderworld/picomatch");
  assert.throws(() => validateRepoSlug("https://github.com/runderworld/picomatch"), /owner\/repo/);
  assert.equal(normalizePackageDirectory("packages/picomatch"), "packages/picomatch");
  assert.throws(() => normalizePackageDirectory("/tmp/package"), /relative to the repository root/);
  assert.throws(() => normalizePackageDirectory("../outside"), /relative path segments/);
});

test("parses an optional major-to-upstream-branch map without duplicates", () => {
  assert.deepEqual(parseMajorBranchMap("2=2.x, 4=master"), { 2: "2.x", 4: "master" });
  assert.deepEqual(parseMajorBranchMap(""), {});
  assert.throws(() => parseMajorBranchMap("2=2.x,2=main"), /Duplicate major/);
  assert.throws(() => parseMajorBranchMap("2=../main"), /Invalid major-to-branch/);
});

test("prefers the CI test script and fails when neither test script exists", () => {
  assert.equal(selectTestScript({ test: "node test.js", "test:ci": "node ci.js" }), "test:ci");
  assert.equal(selectTestScript({ test: "node test.js" }), "test");
  assert.throws(() => selectTestScript({}), /No npm test script/);
});
