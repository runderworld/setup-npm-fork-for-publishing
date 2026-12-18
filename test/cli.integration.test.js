import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { makeFakeTools, readCallsSync } from "./helpers/fake-tools.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cliPath = join(root, "bin", "cli.js");
const nodeBin = dirname(process.execPath);

function command(name, args, cwd) {
  const result = spawnSync(name, args, { cwd, encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`${name} ${args.join(" ")} failed: ${result.stderr}`);
  }
  return result.stdout.trim();
}

async function createUpstream(directory, options = {}) {
  const upstream = join(directory, "upstream");
  const bare = join(directory, "fork.git");
  await mkdir(upstream, { recursive: true });
  command("git", ["init", "-b", "main"], upstream);
  command("git", ["config", "user.name", "Test User"], upstream);
  command("git", ["config", "user.email", "test@example.com"], upstream);
  await writeFile(join(upstream, "package.json"), JSON.stringify({
    name: "upstream-project",
    version: "2.3.3",
    ...(options.hasTestScript === false ? {} : { scripts: { "test:ci": "node -e \"process.exit(0)\"" } })
  }, null, 2) + "\n");
  await mkdir(join(upstream, ".github"), { recursive: true });
  await writeFile(join(upstream, ".github", "copilot-instructions.md"), options.instructions ?? "Existing repository instructions.\n");
  command("git", ["add", "."], upstream);
  command("git", ["commit", "-m", "initial upstream"], upstream);
  command("git", ["clone", "--bare", upstream, bare], directory);
  return { upstream, bare };
}

async function createReleaseRepository(directory, options = {}) {
  const repository = join(directory, "fork");
  const bare = join(directory, "origin.git");
  await mkdir(repository, { recursive: true });
  command("git", ["init", "-b", "main"], repository);
  command("git", ["config", "user.name", "Test User"], repository);
  command("git", ["config", "user.email", "test@example.com"], repository);
  await writeFile(join(repository, "package.json"), JSON.stringify({ name: "source-project", version: "2.3.3" }) + "\n");
  await mkdir(join(repository, ".github", "workflows"), { recursive: true });
  await writeFile(join(repository, ".github/npm-fork-publishing.json"), JSON.stringify({
    upstream: "upstream/project",
    fork: "runderworld/project",
    npmPackage: "@runderworld/project",
    defaultBranch: "main",
    packageDirectory: ".",
    testScript: "test",
    majorBranches: {},
    workflow: ".github/workflows/publish-npm-fork.yml",
    releaseBranchPrefix: "copilot/release-"
  }));
  command("git", ["add", "."], repository);
  command("git", ["commit", "-m", "base"], repository);
  command("git", ["clone", "--bare", repository, bare], directory);
  command("git", ["remote", "add", "origin", bare], repository);
  command("git", ["push", "-u", "origin", "main"], repository);
  if (options.includeReleaseBranch === false) return { repository, bare };
  command("git", ["checkout", "-b", "copilot/release-2.3.4"], repository);
  await writeFile(join(repository, "package.json"), JSON.stringify({
    name: "source-project",
    version: options.packageVersion ?? "2.3.4"
  }) + "\n");
  command("git", ["add", "package.json"], repository);
  command("git", ["commit", "-m", "prepare release"], repository);
  command("git", ["push", "origin", "copilot/release-2.3.4"], repository);
  return { repository, bare };
}

function setupInput(localDestination, continueSetup = true) {
  return [
    "upstream/project",
    "",
    "",
    "",
    "",
    "2=2.x",
    localDestination,
    continueSetup ? "" : "n"
  ].join("\n") + "\n";
}

function runCli(cwd, args, input, fakeEnv) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    cwd,
    input,
    encoding: "utf8",
    env: {
      ...process.env,
      ...fakeEnv,
      TEST_NODE_BIN: nodeBin,
      PATH: fakeEnv.PATH
    },
    timeout: 30000
  });
}

async function temporaryDirectory(t) {
  const directory = await mkdtemp(join(tmpdir(), "npm-fork-cli-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test("setup creates a fork configuration, preserves instructions, and publishes only 0.0.0", async (t) => {
  const directory = await temporaryDirectory(t);
  const { bare } = await createUpstream(directory);
  const fake = await makeFakeTools(directory, { forkBare: bare });
  const localDestination = "fork-clone";
  const result = runCli(directory, ["setup"], setupInput(localDestination), fake.env);

  assert.equal(result.status, 0, result.stderr || result.stdout);
  const clone = join(directory, localDestination);
  const config = JSON.parse(await readFile(join(clone, ".github/npm-fork-publishing.json"), "utf8"));
  assert.equal(config.upstream, "upstream/project");
  assert.equal(config.fork, "runderworld/project");
  assert.equal(config.npmPackage, "@runderworld/project");
  assert.equal(config.defaultBranch, "main");
  assert.equal(config.testScript, "test:ci");
  assert.deepEqual(config.majorBranches, { 2: "2.x" });

  const instructions = await readFile(join(clone, ".github/copilot-instructions.md"), "utf8");
  assert.match(instructions, /Existing repository instructions/);
  assert.match(instructions, /only setup placeholder is exactly `0\.0\.0`/);
  const workflow = await readFile(join(clone, config.workflow), "utf8");
  assert.match(workflow, /base_version:/);
  assert.match(workflow, /npm publish \.\/dist\/\*\.tgz --provenance --access public --ignore-scripts/);
  assert.doesNotMatch(workflow, /NPM_TOKEN/);

  const calls = readCallsSync(fake.env.FAKE_CALLS, readFileSync);
  assert.ok(calls.some((call) => call.command === "gh" && call.args[0] === "repo" && call.args[1] === "fork"));
  const npxCall = calls.find((call) => call.command === "npx");
  assert.ok(npxCall);
  assert.deepEqual(npxCall.args.slice(0, 4), [
    "--yes",
    "setup-npm-trusted-publish@2.3.1",
    "@runderworld/project",
    "--package-version"
  ]);
  assert.equal(npxCall.args[npxCall.args.indexOf("--package-version") + 1], "0.0.0");
  assert.equal(npxCall.args.filter((argument) => argument === "0.0.0").length, 1);
  assert.equal(npxCall.args.some((argument) => argument.startsWith("0.0.0-")), false);
  assert.ok(npxCall.args.includes("--github.repo"));
  assert.ok(npxCall.args.includes("--mfa"));
  assert.equal(command("git", ["--git-dir", bare, "show", "main:.github/npm-fork-publishing.json"], directory).includes('"npmPackage": "@runderworld/project"'), true);
});

test("setup refuses to use an existing repository that is not a fork of the selected upstream", async (t) => {
  const directory = await temporaryDirectory(t);
  const { bare } = await createUpstream(directory);
  const fake = await makeFakeTools(directory, { forkBare: bare, existingFork: true, parent: "someone/else" });
  const result = runCli(directory, ["setup"], setupInput("fork-clone"), fake.env);

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /not a fork of upstream\/project/);
  const calls = readCallsSync(fake.env.FAKE_CALLS, readFileSync);
  assert.equal(calls.some((call) => call.command === "npx"), false);
  assert.equal(calls.some((call) => call.command === "gh" && call.args[0] === "repo" && call.args[1] === "clone"), false);
});

test("setup cancellation creates no fork, clone, or npm package", async (t) => {
  const directory = await temporaryDirectory(t);
  const { bare } = await createUpstream(directory);
  const fake = await makeFakeTools(directory, { forkBare: bare });
  const result = runCli(directory, ["setup"], setupInput("fork-clone", false), fake.env);

  assert.equal(result.status, 0, result.stderr || result.stdout);
  const calls = readCallsSync(fake.env.FAKE_CALLS, readFileSync);
  assert.equal(calls.some((call) => call.command === "gh" && call.args[0] === "repo" && call.args[1] === "fork"), false);
  assert.equal(calls.some((call) => call.command === "npx"), false);
});

test("setup detects an existing generated instructions section before writing workflow files", async (t) => {
  const directory = await temporaryDirectory(t);
  const { bare } = await createUpstream(directory, { instructions: "<!-- setup-npm-fork-for-publishing -->\n" });
  const fake = await makeFakeTools(directory, { forkBare: bare });
  const result = runCli(directory, ["setup"], setupInput("fork-clone"), fake.env);
  const clone = join(directory, "fork-clone");

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /instructions already exist/);
  assert.equal(await readFile(join(clone, ".github/workflows/publish-npm-fork.yml"), "utf8").catch(() => null), null);
  assert.equal(await readFile(join(clone, ".github/npm-fork-publishing.json"), "utf8").catch(() => null), null);
  assert.equal(readCallsSync(fake.env.FAKE_CALLS, readFileSync).some((call) => call.command === "npx"), false);
});

test("setup refuses repositories without a supported npm test script", async (t) => {
  const directory = await temporaryDirectory(t);
  const { bare } = await createUpstream(directory, { hasTestScript: false });
  const fake = await makeFakeTools(directory, { forkBare: bare });
  const result = runCli(directory, ["setup"], setupInput("fork-clone"), fake.env);

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /No npm test script/);
  assert.equal(readCallsSync(fake.env.FAKE_CALLS, readFileSync).some((call) => call.command === "npx"), false);
});

test("release validates the pushed branch, dispatches with both versions, and waits for Actions", async (t) => {
  const directory = await temporaryDirectory(t);
  const { repository } = await createReleaseRepository(directory);

  const fake = await makeFakeTools(directory);
  const result = runCli(repository, ["release", "--base-version", "2.3.3", "--publish-version", "2.3.4"], "\n", fake.env);

  assert.equal(result.status, 0, result.stderr || result.stdout);
  const calls = readCallsSync(fake.env.FAKE_CALLS, readFileSync);
  const workflowCall = calls.find((call) => call.command === "gh" && call.args[0] === "workflow" && call.args[1] === "run");
  assert.ok(workflowCall);
  assert.ok(workflowCall.args.includes("publish-npm-fork.yml"));
  assert.ok(workflowCall.args.includes("--field"));
  assert.ok(workflowCall.args.includes("base_version=2.3.3"));
  assert.ok(workflowCall.args.includes("version=2.3.4"));
  assert.ok(calls.some((call) => call.command === "gh" && call.args[0] === "run" && call.args[1] === "watch" && call.args[2] === "123"));
  assert.equal(calls.some((call) => call.command === "npx"), false);
});

test("release refuses a missing or mismatched remote release branch", async (t) => {
  const directory = await temporaryDirectory(t);
  const { repository } = await createReleaseRepository(directory, { packageVersion: "2.3.5" });
  const fake = await makeFakeTools(directory);
  const mismatch = runCli(repository, ["release", "--base-version", "2.3.3", "--publish-version", "2.3.4"], "\n", fake.env);

  assert.notEqual(mismatch.status, 0);
  assert.match(mismatch.stderr, /expected 2\.3\.4/);
  assert.equal(readCallsSync(fake.env.FAKE_CALLS, readFileSync).some((call) => call.command === "gh" && call.args[0] === "workflow"), false);
});

test("release cancellation and missing branch do not dispatch a workflow", async (t) => {
  const directory = await temporaryDirectory(t);
  const { repository } = await createReleaseRepository(directory);
  const fake = await makeFakeTools(directory);
  const cancelled = runCli(repository, ["release", "--base-version", "2.3.3", "--publish-version", "2.3.4"], "n\n", fake.env);

  assert.equal(cancelled.status, 0, cancelled.stderr || cancelled.stdout);
  assert.equal(readCallsSync(fake.env.FAKE_CALLS, readFileSync).some((call) => call.command === "gh" && call.args[0] === "workflow"), false);

  const missingDirectory = await mkdtemp(join(tmpdir(), "npm-fork-cli-test-missing-"));
  t.after(() => rm(missingDirectory, { recursive: true, force: true }));
  const missing = await createReleaseRepository(missingDirectory, { includeReleaseBranch: false });
  const missingFake = await makeFakeTools(missingDirectory);
  const failed = runCli(missing.repository, ["release", "--base-version", "2.3.3", "--publish-version", "2.3.4"], "\n", missingFake.env);

  assert.notEqual(failed.status, 0);
  assert.equal(readCallsSync(missingFake.env.FAKE_CALLS, readFileSync).some((call) => call.command === "gh" && call.args[0] === "workflow"), false);
});

test("release rejects invalid versions before dispatching", async (t) => {
  const directory = await temporaryDirectory(t);
  const fake = await makeFakeTools(directory);
  const result = runCli(directory, ["release", "--base-version", "2.3.4", "--publish-version", "2.3.3"], "\n", fake.env);

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /must be greater than the base version/);
  const calls = readCallsSync(fake.env.FAKE_CALLS, readFileSync);
  assert.equal(calls.some((call) => call.command === "gh" && call.args[0] === "workflow"), false);
});

test("release validates its CLI options and stable-version format", async (t) => {
  const directory = await temporaryDirectory(t);
  const fake = await makeFakeTools(directory);
  const missing = runCli(directory, ["release", "--publish-version", "2.3.4"], "", fake.env);
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /Usage:/);
  const legacyOption = runCli(directory, ["release", "--base-version", "2.3.3", "--version", "2.3.4"], "", fake.env);
  assert.notEqual(legacyOption.status, 0);
  assert.match(legacyOption.stderr, /Unknown option: --version/);
  const unknown = runCli(directory, ["release", "--base-version", "2.3.3", "--publish-version", "2.3.4", "--force", "yes"], "", fake.env);
  assert.notEqual(unknown.status, 0);
  assert.match(unknown.stderr, /Unknown option: --force/);
  const prerelease = runCli(directory, ["release", "--base-version", "2.3.3", "--publish-version", "2.3.4-rc.1"], "", fake.env);
  assert.notEqual(prerelease.status, 0);
  assert.match(prerelease.stderr, /stable semantic version/);
});

test("release reports dispatch success without claiming completion when run ID is not returned", async (t) => {
  const directory = await temporaryDirectory(t);
  const { repository } = await createReleaseRepository(directory);
  const fake = await makeFakeTools(directory, { noRunUrl: true });
  const result = runCli(repository, ["release", "--base-version", "2.3.3", "--publish-version", "2.3.4"], "\n", fake.env);

  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /Check GitHub Actions/);
  assert.doesNotMatch(result.stdout, /Published @runderworld\/project/);
  assert.equal(readCallsSync(fake.env.FAKE_CALLS, readFileSync).some((call) => call.command === "gh" && call.args[0] === "run" && call.args[1] === "watch"), false);
});

test("trust renewal reuses 0.0.0 and configures the saved repository workflow", async (t) => {
  const directory = await temporaryDirectory(t);
  const repo = join(directory, "fork");
  await mkdir(join(repo, ".github"), { recursive: true });
  await writeFile(join(repo, ".github/npm-fork-publishing.json"), JSON.stringify({
    fork: "runderworld/project",
    npmPackage: "@runderworld/project",
    workflow: ".github/workflows/publish-npm-fork.yml"
  }));
  const fake = await makeFakeTools(directory);
  const result = runCli(repo, ["trust"], "\n", fake.env);

  assert.equal(result.status, 0, result.stderr || result.stdout);
  const calls = readCallsSync(fake.env.FAKE_CALLS, readFileSync);
  const npxCall = calls.find((call) => call.command === "npx");
  assert.ok(npxCall);
  assert.equal(npxCall.args[npxCall.args.indexOf("--package-version") + 1], "0.0.0");
  assert.ok(npxCall.args.includes("runderworld/project"));
  assert.ok(npxCall.args.includes("publish-npm-fork.yml"));
  assert.equal(npxCall.args.includes("0.0.1"), false);
});

test("help is available without external tools and invalid commands fail clearly", async (t) => {
  const directory = await temporaryDirectory(t);
  const fake = await makeFakeTools(directory);
  const help = runCli(directory, ["--help"], "", fake.env);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /release --base-version/);
  assert.match(help.stdout, /setup-npm-fork-for-publishing trust/);
  const invalid = runCli(directory, ["unknown"], "", fake.env);
  assert.notEqual(invalid.status, 0);
  assert.match(invalid.stderr, /Unknown command/);
});
