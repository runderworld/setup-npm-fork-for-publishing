import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

test("package metadata exposes the npx executable and supported runtime", async () => {
  const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  assert.equal(pkg.name, "@runderworld/setup-npm-fork-for-publishing");
  assert.equal(pkg.bin["setup-npm-fork-for-publishing"], "./bin/cli.js");
  assert.equal(pkg.engines.node, ">=22.14.0");
  assert.equal(pkg.engines.npm, ">=11.15.0");
  assert.ok(pkg.files.includes("bin/"));
  assert.ok(pkg.files.includes("lib/"));
  assert.ok(pkg.files.includes("CHANGELOG.md"));
  assert.equal(pkg.files.includes("test/"), false);
});
