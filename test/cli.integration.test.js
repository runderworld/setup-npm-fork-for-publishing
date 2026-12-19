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

async function createPullRequestReleaseRepository(directory, options = {}) {
  const { upstream, bare: upstreamBare } = await createUpstream(directory);
  if (options.conflict) {
    await writeFile(join(upstream, "shared.txt"), "base\n");
    command("git", ["add", "shared.txt"], upstream);
    command("git", ["commit", "-m", "add shared file"], upstream);
  }
  const pullBaseSha = command("git", ["rev-parse", "main"], upstream);
  command("git", ["checkout", "-b", "2.x"], upstream);
  await writeFile(join(upstream, "source-branch.txt"), "selected release line\n");
  if (options.conflict) await writeFile(join(upstream, "shared.txt"), "source branch\n");
  command("git", ["add", "source-branch.txt"], upstream);
  if (options.conflict) command("git", ["add", "shared.txt"], upstream);
  command("git", ["commit", "-m", "prepare 2.x source branch"], upstream);
  let sourceSha = command("git", ["rev-parse", "HEAD"], upstream);
  command("git", ["tag", "-a", "v2.3.3", "-m", "version 2.3.3"], upstream);
  command("git", ["checkout", "main"], upstream);
  command("git", ["checkout", "-b", "pr-head"], upstream);
  await writeFile(join(upstream, "pull-request.txt"), "upstream PR change\n");
  if (options.conflict) await writeFile(join(upstream, "shared.txt"), "PR change\n");
  command("git", ["add", "pull-request.txt"], upstream);
  if (options.conflict) command("git", ["add", "shared.txt"], upstream);
  command("git", ["commit", "-m", "upstream PR change"], upstream);
  const headSha = command("git", ["rev-parse", "HEAD"], upstream);
  let baseSha = pullBaseSha;
  let mergeSha = null;
  command("git", ["push", upstreamBare, "main", "2.x", "pr-head", "refs/tags/v2.3.3"], upstream);
  command("git", ["--git-dir", upstreamBare, "update-ref", "refs/pull/42/head", headSha], directory);
  if (options.merged) {
    command("git", ["checkout", "main"], upstream);
    command("git", ["merge", "--no-ff", "pr-head", "-m", "merge upstream PR"], upstream);
    mergeSha = command("git", ["rev-parse", "main"], upstream);
    await writeFile(join(upstream, "after-merge.txt"), "newer upstream change\n");
    command("git", ["add", "after-merge.txt"], upstream);
    command("git", ["commit", "-m", "advance upstream after merge"], upstream);
    sourceSha = command("git", ["rev-parse", "main"], upstream);
    command("git", ["push", upstreamBare, "main"], upstream);
  }

  const repository = join(directory, "fork");
  await mkdir(repository, { recursive: true });
  command("git", ["clone", upstream, repository], directory);
  command("git", ["config", "user.name", "Test User"], repository);
  command("git", ["config", "user.email", "test@example.com"], repository);
  await mkdir(join(repository, ".github"), { recursive: true });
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
  command("git", ["add", ".github/npm-fork-publishing.json"], repository);
  command("git", ["commit", "-m", "configure fork publishing"], repository);
  const originBare = join(directory, "origin.git");
  command("git", ["clone", "--bare", repository, originBare], directory);
  command("git", ["remote", "set-url", "origin", originBare], repository);
  command("git", ["remote", "add", "upstream", upstreamBare], repository);
  return {
    repository,
    originBare,
    upstream,
    upstreamBare,
    pullRequest: {
      base: { ref: "main", sha: baseSha },
      head: { sha: headSha },
      merged_at: options.merged ? "2026-01-01T00:00:00Z" : null,
      merge_commit_sha: mergeSha
    },
    sourceSha
  };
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
    timeout: 60000
  });
}

async function startCloudBackport(t) {
  const directory = await temporaryDirectory(t);
  const fixture = await createPullRequestReleaseRepository(directory, { conflict: true });
  const fake = await makeFakeTools(directory, { pullRequest: fixture.pullRequest });
  const args = [
    "release", "--pr", "42", "--source-branch", "2.x", "--publish-version", "2.3.4"
  ];
  const started = runCli(fixture.repository, args, "\n", fake.env);
  assert.equal(started.status, 0, started.stderr || started.stdout);
  return {
    ...fixture,
    args,
    directory,
    fake,
    worktree: join(directory, "fork-release-2.3.4")
  };
}

async function pushAgentBackport(directory, originBare, options = {}) {
  const checkout = join(directory, "agent-checkout");
  command("git", ["clone", originBare, checkout], directory);
  command("git", ["config", "user.name", "Copilot Agent"], checkout);
  command("git", ["config", "user.email", "agent@example.com"], checkout);
  if (options.unrelated) {
    command("git", ["checkout", "--orphan", "agent-result"], checkout);
  } else {
    command("git", ["checkout", "-b", "agent-result", "origin/copilot/backport-2.3.4"], checkout);
  }
  for (const [path, content] of Object.entries(options.files ?? {})) {
    await writeFile(join(checkout, path), content);
  }
  command("git", ["add", "-A"], checkout);
  command("git", ["commit", "-m", "backport upstream PR"], checkout);
  command("git", [
    "push",
    ...(options.unrelated ? ["--force"] : []),
    "origin",
    "HEAD:refs/heads/copilot/backport-2.3.4"
  ], checkout);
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

test("release rebases an upstream PR onto the selected branch, versions and pushes it, then dispatches", async (t) => {
  const directory = await temporaryDirectory(t);
  const { repository, originBare, pullRequest, sourceSha } = await createPullRequestReleaseRepository(directory);
  const fake = await makeFakeTools(directory, { pullRequest });
  const result = runCli(repository, [
    "release", "--pr", "42", "--source-branch", "2.x", "--publish-version", "2.3.4"
  ], "\n\n", fake.env);

  assert.equal(result.status, 0, result.stderr || result.stdout);
  const releaseRef = "refs/heads/copilot/release-2.3.4";
  assert.equal(command("git", ["--git-dir", originBare, "show", `${releaseRef}:package.json`], directory)
    .includes('"version": "2.3.4"'), true);
  assert.equal(command("git", ["--git-dir", originBare, "show", `${releaseRef}:source-branch.txt`], directory), "selected release line");
  assert.equal(command("git", ["--git-dir", originBare, "show", `${releaseRef}:pull-request.txt`], directory), "upstream PR change");
  assert.equal(command("git", ["--git-dir", originBare, "merge-base", releaseRef, sourceSha], directory), sourceSha);

  const calls = readCallsSync(fake.env.FAKE_CALLS, readFileSync);
  assert.ok(calls.some((call) => call.command === "npm" && call.args[0] === "version"));
  const workflowCall = calls.find((call) => call.command === "gh" && call.args[0] === "workflow" && call.args[1] === "run");
  assert.ok(workflowCall);
  assert.ok(workflowCall.args.includes("base_version=2.3.3"));
  assert.ok(workflowCall.args.includes("version=2.3.4"));
});

test("the no-argument menu guides through a PR release", async (t) => {
  const directory = await temporaryDirectory(t);
  const { repository, originBare, pullRequest } = await createPullRequestReleaseRepository(directory);
  const configPath = join(repository, ".github/npm-fork-publishing.json");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  config.majorBranches = { 2: "2.x" };
  await writeFile(configPath, JSON.stringify(config));
  command("git", ["add", configPath], repository);
  command("git", ["commit", "-m", "configure release branch map"], repository);
  const fake = await makeFakeTools(directory, { pullRequest });
  const result = runCli(repository, [], "9\n1\n0\n42\n-bad\n\ninvalid\n2.3.4\n\n\n", fake.env);

  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /What would you like to do\?/);
  assert.match(result.stdout, /Prepare and publish a release/);
  assert.match(result.stdout, /Upstream pull request number/);
  assert.match(result.stdout, /Upstream source branch/);
  assert.match(result.stdout, /Configured upstream branches: 2\.x/);
  assert.match(result.stdout, /Stable version to publish/);
  assert.match(result.stderr, /Choose 1, 2, 3, or 0/);
  assert.match(result.stderr, /positive pull request number/);
  assert.match(result.stderr, /Expected a stable semantic version/);
  assert.equal(command("git", ["--git-dir", originBare, "show", "refs/heads/copilot/release-2.3.4:package.json"], directory)
    .includes('"version": "2.3.4"'), true);
});

test("the command menu can exit without invoking setup", async (t) => {
  const directory = await temporaryDirectory(t);
  const fake = await makeFakeTools(directory);
  const result = runCli(directory, [], "0\n", fake.env);

  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /Choose a command/);
  assert.equal(await readFile(fake.env.FAKE_CALLS, "utf8").catch(() => ""), "");
});

test("release prompts for a missing PR while preserving an explicitly selected source branch", async (t) => {
  const directory = await temporaryDirectory(t);
  const { repository, pullRequest } = await createPullRequestReleaseRepository(directory);
  const fake = await makeFakeTools(directory, { pullRequest });
  const result = runCli(repository, [
    "release", "--source-branch", "2.x", "--publish-version", "2.3.4"
  ], "42\n\n\n", fake.env);

  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /Upstream pull request number/);
  assert.doesNotMatch(result.stdout, /Upstream source branch/);
  assert.doesNotMatch(result.stdout, /Stable version to publish/);
});

test("guided release accepts an annotated upstream tag", async (t) => {
  const directory = await temporaryDirectory(t);
  const { repository, originBare, pullRequest, sourceSha } = await createPullRequestReleaseRepository(directory);
  const fake = await makeFakeTools(directory, { pullRequest });
  const result = runCli(repository, ["release"], "42\nv2.3.3\n2.3.4\n\n\n", fake.env);

  assert.equal(result.status, 0, result.stderr || result.stdout);
  const releaseRef = "refs/heads/copilot/release-2.3.4";
  assert.equal(command("git", ["--git-dir", originBare, "merge-base", releaseRef, sourceSha], directory), sourceSha);
  assert.equal(command("git", ["--git-dir", originBare, "show", `${releaseRef}:pull-request.txt`], directory), "upstream PR change");
});

test("tag release starts and resumes a reviewed backport on conflict", async (t) => {
  const directory = await temporaryDirectory(t);
  const { repository, originBare, upstreamBare, pullRequest } = await createPullRequestReleaseRepository(directory, { conflict: true, merged: true });
  const fake = await makeFakeTools(directory, { pullRequest });
  const args = ["release", "--pr", "42", "--source-tag", "v2.3.3", "--publish-version", "2.3.4"];
  const started = runCli(repository, args, "\n", fake.env);

  assert.equal(started.status, 0, started.stderr || started.stdout);
  assert.match(started.stdout, /no publish workflow was dispatched/);
  const tagCommit = command("git", ["--git-dir", upstreamBare, "rev-parse", "refs/tags/v2.3.3^{commit}"], directory);
  assert.equal(command("git", ["--git-dir", originBare, "rev-parse", "refs/heads/copilot/backport-2.3.4"], directory), tagCommit);
  await pushAgentBackport(directory, originBare, {
    files: { "shared.txt": "backported fix\n", "pull-request.txt": "upstream PR change\n" }
  });
  const resumed = runCli(repository, args, "\n\n", fake.env);
  assert.equal(resumed.status, 0, resumed.stderr || resumed.stdout);
  assert.equal(command("git", ["--git-dir", originBare, "show", "refs/heads/copilot/release-2.3.4:shared.txt"], directory), "backported fix");
});

test("release refuses conflicting branch and tag options", async (t) => {
  const directory = await temporaryDirectory(t);
  const fake = await makeFakeTools(directory);
  const result = runCli(directory, [
    "release", "--pr", "42", "--source-branch", "main", "--source-tag", "v2.3.3", "--publish-version", "2.3.4"
  ], "", fake.env);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /either --source-branch or --source-tag/);
});

test("guided release rejects missing or ambiguous refs before accepting a branch", async (t) => {
  const directory = await temporaryDirectory(t);
  const { repository, upstreamBare, pullRequest } = await createPullRequestReleaseRepository(directory);
  command("git", ["--git-dir", upstreamBare, "update-ref", "refs/heads/v2.3.3", pullRequest.base.sha], directory);
  const fake = await makeFakeTools(directory, { pullRequest });
  const result = runCli(repository, ["release"], "42\nmissing\nv2.3.3\n2.x\n2.3.4\nn\n", fake.env);

  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stderr, /No upstream branch or tag named missing/);
  assert.match(result.stderr, /Both an upstream branch and tag are named v2\.3\.3/);
  assert.match(result.stdout, /Rebase PR changes onto upstream\/2\.x/);
});

test("release refuses tags combined with prepared-branch options and missing tags", async (t) => {
  const directory = await temporaryDirectory(t);
  const { repository, pullRequest } = await createPullRequestReleaseRepository(directory);
  const fake = await makeFakeTools(directory, { pullRequest });
  const conflicting = runCli(repository, [
    "release", "--source-tag", "v2.3.3", "--base-version", "2.3.3", "--publish-version", "2.3.4"
  ], "", fake.env);
  assert.notEqual(conflicting.status, 0);
  assert.match(conflicting.stderr, /Use either --base-version/);
  const missing = runCli(repository, [
    "release", "--pr", "42", "--source-tag", "v0.0.1", "--publish-version", "2.3.4"
  ], "", fake.env);
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /couldn't find remote ref/);
});

test("release uses a tag that already contains the merged PR without replaying it", async (t) => {
  const directory = await temporaryDirectory(t);
  const { repository, upstreamBare, originBare, pullRequest, sourceSha } = await createPullRequestReleaseRepository(directory, { merged: true });
  command("git", ["--git-dir", upstreamBare, "update-ref", "refs/tags/after-merge", sourceSha], directory);
  const fake = await makeFakeTools(directory, { pullRequest });
  const result = runCli(repository, [
    "release", "--pr", "42", "--source-tag", "after-merge", "--publish-version", "2.3.4"
  ], "\n\n", fake.env);

  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /already merged into after-merge; using that tag/);
  assert.equal(command("git", ["--git-dir", originBare, "rev-parse", "refs/heads/copilot/release-2.3.4^"], directory), sourceSha);
});

test("release refuses a merged PR without a merge commit for its target branch", async (t) => {
  const directory = await temporaryDirectory(t);
  const { repository, pullRequest } = await createPullRequestReleaseRepository(directory, { merged: true });
  const fake = await makeFakeTools(directory, {
    pullRequest: { ...pullRequest, merge_commit_sha: null }
  });
  const result = runCli(repository, [
    "release", "--pr", "42", "--source-branch", "main", "--publish-version", "2.3.4"
  ], "", fake.env);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /no merge commit/);
});

test("release uses the source branch directly when the upstream PR is already merged there", async (t) => {
  const directory = await temporaryDirectory(t);
  const { repository, originBare, pullRequest, sourceSha } = await createPullRequestReleaseRepository(directory, { merged: true });
  const fake = await makeFakeTools(directory, { pullRequest });
  const result = runCli(repository, [
    "release", "--pr", "42", "--source-branch", "main", "--publish-version", "2.3.4"
  ], "\n\n", fake.env);

  assert.equal(result.status, 0, result.stderr || result.stdout);
  const releaseRef = "refs/heads/copilot/release-2.3.4";
  assert.equal(command("git", ["--git-dir", originBare, "rev-parse", `${releaseRef}^`], directory), sourceSha);
  assert.equal(command("git", ["--git-dir", originBare, "show", `${releaseRef}:pull-request.txt`], directory), "upstream PR change");
  assert.equal(command("git", ["--git-dir", originBare, "show", `${releaseRef}:after-merge.txt`], directory), "newer upstream change");
  assert.match(result.stdout, /already merged into main/);
});

test("release refuses a merged PR whose merge commit is absent from the source branch", async (t) => {
  const directory = await temporaryDirectory(t);
  const { repository, pullRequest } = await createPullRequestReleaseRepository(directory, { merged: true });
  const fake = await makeFakeTools(directory, {
    pullRequest: { ...pullRequest, merge_commit_sha: "f".repeat(40) }
  });
  const result = runCli(repository, [
    "release", "--pr", "42", "--source-branch", "main", "--publish-version", "2.3.4"
  ], "", fake.env);

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /merge commit.*not present/);
});

test("release can backport a merged PR after its original base branch advances", async (t) => {
  const directory = await temporaryDirectory(t);
  const { repository, originBare, pullRequest } = await createPullRequestReleaseRepository(directory, { merged: true });
  const fake = await makeFakeTools(directory, { pullRequest });
  const result = runCli(repository, [
    "release", "--pr", "42", "--source-branch", "2.x", "--publish-version", "2.3.4"
  ], "\n\n", fake.env);

  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(command("git", ["--git-dir", originBare, "show", "refs/heads/copilot/release-2.3.4:pull-request.txt"], directory), "upstream PR change");
});

test("release cancellation leaves the upstream PR and fork unchanged", async (t) => {
  const directory = await temporaryDirectory(t);
  const { repository, originBare, pullRequest } = await createPullRequestReleaseRepository(directory);
  const fake = await makeFakeTools(directory, { pullRequest });
  const result = runCli(repository, [
    "release", "--pr", "42", "--source-branch", "2.x", "--publish-version", "2.3.4"
  ], "n\n", fake.env);

  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.notEqual(spawnSync("git", [
    "--git-dir", originBare, "show-ref", "--verify", "refs/heads/copilot/release-2.3.4"
  ], { cwd: directory }).status, 0);
  assert.equal(readCallsSync(fake.env.FAKE_CALLS, readFileSync).some((call) => call.args[0] === "workflow"), false);
});

test("release starts a Copilot backport task on conflict and resumes after its PR is merged", async (t) => {
  const directory = await temporaryDirectory(t);
  const { repository, originBare, pullRequest } = await createPullRequestReleaseRepository(directory, { conflict: true });
  const fake = await makeFakeTools(directory, { pullRequest });
  const args = [
    "release", "--pr", "42", "--source-branch", "2.x", "--publish-version", "2.3.4"
  ];
  const result = runCli(repository, args, "\n", fake.env);

  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /does not rebase cleanly onto 2\.x/);
  assert.match(result.stdout, /no publish workflow was dispatched/);
  const taskFile = join(directory, "fork-release-2.3.4", ".copilot-backport-task.md");
  assert.match(await readFile(taskFile, "utf8"), /Backport upstream pull request 42/);
  assert.match(await readFile(taskFile, "utf8"), /copilot-backport-base: copilot\/backport-2\.3\.4 [0-9a-f]{40}/);
  assert.match(result.stdout, /Copilot is preparing the backport/);
  assert.match(result.stdout, /copilot\/tasks\/123/);
  assert.equal(readCallsSync(fake.env.FAKE_CALLS, readFileSync).some((call) => call.args[0] === "workflow"), false);

  const worktree = join(directory, "fork-release-2.3.4");
  const pending = runCli(repository, args, "", fake.env);
  assert.equal(pending.status, 0, pending.stderr || pending.stdout);
  assert.match(pending.stdout, /not merged/);
  assert.equal(readCallsSync(fake.env.FAKE_CALLS, readFileSync).filter((call) => call.args[0] === "agent-task").length, 1);

  await pushAgentBackport(directory, originBare, {
    files: {
      "shared.txt": "backported fix\n",
      "pull-request.txt": "upstream PR change\n"
    }
  });

  const resumed = runCli(repository, args, "\n\n", fake.env);

  assert.equal(resumed.status, 0, resumed.stderr || resumed.stdout);
  assert.match(resumed.stdout, /Found the merged Copilot backport/);
  assert.match(resumed.stdout, /Ready to publish/);
  const releaseRef = "refs/heads/copilot/release-2.3.4";
  assert.equal(command("git", ["--git-dir", originBare, "show", `${releaseRef}:package.json`], directory)
    .includes('"version": "2.3.4"'), true);
  assert.equal(command("git", ["--git-dir", originBare, "show", `${releaseRef}:shared.txt`], directory), "backported fix");
  assert.equal(command("git", ["--git-dir", originBare, "show", `${releaseRef}:pull-request.txt`], directory), "upstream PR change");
  assert.notEqual(spawnSync("git", [
    "--git-dir", originBare, "cat-file", "-e", `${releaseRef}:.copilot-backport-task.md`
  ], { cwd: directory }).status, 0);
  const calls = readCallsSync(fake.env.FAKE_CALLS, readFileSync);
  const agentCall = calls.find((call) => call.command === "gh" && call.args[0] === "agent-task");
  assert.ok(agentCall);
  assert.ok(agentCall.args.includes("--from-file"));
  assert.ok(agentCall.args.includes("--repo"));
  assert.ok(agentCall.args.includes("runderworld/project"));
  assert.ok(agentCall.args.includes("--base"));
  assert.ok(agentCall.args.includes("copilot/backport-2.3.4"));
  assert.ok(calls.some((call) => call.args[0] === "workflow"));
});

test("release leaves the conflict intact when GitHub CLI cannot start Copilot tasks", async (t) => {
  const directory = await temporaryDirectory(t);
  const fixture = await createPullRequestReleaseRepository(directory, { conflict: true });
  const fake = await makeFakeTools(directory, {
    pullRequest: fixture.pullRequest,
    ghVersion: "2.79.0"
  });
  const result = runCli(fixture.repository, [
    "release", "--pr", "42", "--source-branch", "2.x", "--publish-version", "2.3.4"
  ], "\n", fake.env);

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /GitHub CLI >=2\.80\.0 is required/);
  assert.notEqual(spawnSync("git", [
    "--git-dir", fixture.originBare, "show-ref", "--verify", "refs/heads/copilot/backport-2.3.4"
  ], { cwd: directory }).status, 0);
  assert.equal(readCallsSync(fake.env.FAKE_CALLS, readFileSync).some((call) => call.args[0] === "agent-task"), false);
  assert.match(command("git", ["status", "--porcelain"], join(directory, "fork-release-2.3.4")), /UU shared\.txt/);
});

test("release preserves an unfinished local rebase for manual agent resolution", async (t) => {
  const directory = await temporaryDirectory(t);
  const fixture = await createPullRequestReleaseRepository(directory, { conflict: true });
  const worktree = join(directory, "fork-release-2.3.4");
  command("git", [
    "fetch", "--no-tags", "upstream",
    "+refs/pull/42/head:refs/remotes/upstream/pull-42"
  ], fixture.repository);
  command("git", [
    "fetch", "--no-tags", "upstream",
    "+refs/heads/2.x:refs/remotes/upstream/2.x"
  ], fixture.repository);
  command("git", [
    "worktree", "add", "-b", "copilot/release-2.3.4", worktree, "refs/remotes/upstream/pull-42"
  ], fixture.repository);
  const mergeBase = command("git", [
    "merge-base", "refs/remotes/upstream/pull-42", fixture.pullRequest.base.sha
  ], fixture.repository);
  const rebase = spawnSync("git", [
    "rebase", "--onto", "refs/remotes/upstream/2.x", mergeBase
  ], { cwd: worktree, encoding: "utf8" });
  assert.notEqual(rebase.status, 0);

  const fake = await makeFakeTools(directory, { pullRequest: fixture.pullRequest });
  const result = runCli(fixture.repository, [
    "release", "--pr", "42", "--source-branch", "2.x", "--publish-version", "2.3.4"
  ], "", fake.env);

  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /unfinished rebase/);
  assert.match(await readFile(join(worktree, ".copilot-backport-task.md"), "utf8"), /Backport upstream pull request 42/);
  assert.equal(readCallsSync(fake.env.FAKE_CALLS, readFileSync).some((call) => call.args[0] === "agent-task"), false);
});

test("release refuses to sync a Copilot backport after the source branch has moved", async (t) => {
  const fixture = await startCloudBackport(t);
  command("git", ["checkout", "2.x"], fixture.upstream);
  await writeFile(join(fixture.upstream, "source-branch.txt"), "updated release line\n");
  command("git", ["add", "source-branch.txt"], fixture.upstream);
  command("git", ["commit", "-m", "advance release line"], fixture.upstream);
  command("git", ["push", fixture.upstreamBare, "2.x"], fixture.upstream);

  const result = runCli(fixture.repository, fixture.args, "", fixture.fake.env);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /changed after the Copilot task started/);
  assert.equal(readCallsSync(fixture.fake.env.FAKE_CALLS, readFileSync).some((call) => call.args[0] === "workflow"), false);
});

test("release rejects a rewritten Copilot backport base before finalizing", async (t) => {
  const fixture = await startCloudBackport(t);
  await pushAgentBackport(fixture.directory, fixture.originBare, {
    unrelated: true,
    files: { "backport.txt": "unrelated history\n" }
  });

  const result = runCli(fixture.repository, fixture.args, "", fixture.fake.env);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /no longer descends from its recorded source commit/);
  assert.equal(readCallsSync(fixture.fake.env.FAKE_CALLS, readFileSync).some((call) => call.args[0] === "workflow"), false);
});

test("release preserves local worktree edits when an agent backport is merged", async (t) => {
  const fixture = await startCloudBackport(t);
  await pushAgentBackport(fixture.directory, fixture.originBare, {
    files: { "shared.txt": "backported fix\n" }
  });
  await writeFile(join(fixture.worktree, "source-branch.txt"), "local edit\n");

  const result = runCli(fixture.repository, fixture.args, "", fixture.fake.env);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /worktree has local changes/);
  assert.equal(await readFile(join(fixture.worktree, "source-branch.txt"), "utf8"), "local edit\n");
});

test("release refuses invalid PR numbers and dirty worktrees before fetching a PR", async (t) => {
  const directory = await temporaryDirectory(t);
  const { repository } = await createReleaseRepository(directory, { includeReleaseBranch: false });
  const fake = await makeFakeTools(directory);
  const invalidNumber = runCli(repository, [
    "release", "--pr", "0", "--source-branch", "main", "--publish-version", "2.3.4"
  ], "", fake.env);
  assert.notEqual(invalidNumber.status, 0);
  assert.match(invalidNumber.stderr, /Invalid upstream pull request number/);

  await writeFile(join(repository, "uncommitted.txt"), "keep this change\n");
  const dirty = runCli(repository, [
    "release", "--pr", "42", "--source-branch", "main", "--publish-version", "2.3.4"
  ], "", fake.env);
  assert.notEqual(dirty.status, 0);
  assert.match(dirty.stderr, /Commit or remove local changes/);
  const calls = readCallsSync(fake.env.FAKE_CALLS, readFileSync);
  assert.equal(calls.some((call) => call.args[0] === "api" && call.args[1] === "repos/upstream/project/pulls/42"), false);
});

test("release refuses an existing path intended for a new worktree", async (t) => {
  const directory = await temporaryDirectory(t);
  const { repository } = await createReleaseRepository(directory, { includeReleaseBranch: false });
  const worktreePath = join(directory, "fork-release-2.3.4");
  await mkdir(worktreePath);
  const fake = await makeFakeTools(directory);
  const result = runCli(repository, [
    "release", "--pr", "42", "--source-branch", "main", "--publish-version", "2.3.4"
  ], "", fake.env);

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Release worktree path already exists/);
});

test("release refuses existing local and remote release branches", async (t) => {
  const directory = await temporaryDirectory(t);
  const { repository } = await createReleaseRepository(directory, { includeReleaseBranch: false });
  const fake = await makeFakeTools(directory);
  command("git", ["branch", "copilot/release-2.3.4"], repository);
  const local = runCli(repository, [
    "release", "--pr", "42", "--source-branch", "main", "--publish-version", "2.3.4"
  ], "", fake.env);
  assert.notEqual(local.status, 0);
  assert.match(local.stderr, /Local release branch already exists/);

  command("git", ["push", "origin", "main:refs/heads/copilot/release-2.3.5"], repository);
  const remote = runCli(repository, [
    "release", "--pr", "42", "--source-branch", "main", "--publish-version", "2.3.5"
  ], "", fake.env);
  assert.notEqual(remote.status, 0);
  assert.match(remote.stderr, /Remote release branch already exists/);
});

test("release rejects incomplete or changed upstream PR metadata and non-incrementing versions", async (t) => {
  const directory = await temporaryDirectory(t);
  const { repository, pullRequest } = await createPullRequestReleaseRepository(directory);
  const incompleteFake = await makeFakeTools(directory, { pullRequest: {} });
  const incomplete = runCli(repository, [
    "release", "--pr", "42", "--source-branch", "2.x", "--publish-version", "2.3.4"
  ], "", incompleteFake.env);
  assert.notEqual(incomplete.status, 0);
  assert.match(incomplete.stderr, /incomplete commit information/);

  const changedFake = await makeFakeTools(directory, {
    pullRequest: { ...pullRequest, head: { sha: "f".repeat(40) } }
  });
  const changed = runCli(repository, [
    "release", "--pr", "42", "--source-branch", "2.x", "--publish-version", "2.3.4"
  ], "", changedFake.env);
  assert.notEqual(changed.status, 0);
  assert.match(changed.stderr, /changed while it was being fetched/);

  const unchangedFake = await makeFakeTools(directory, { pullRequest });
  const unchangedVersion = runCli(repository, [
    "release", "--pr", "42", "--source-branch", "2.x", "--publish-version", "2.3.3"
  ], "", unchangedFake.env);
  assert.notEqual(unchangedVersion.status, 0);
  assert.match(unchangedVersion.stderr, /must be greater than 2\.x's package version/);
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
  const { repository } = await createReleaseRepository(directory);
  const fake = await makeFakeTools(directory);
  const noOptions = runCli(repository, ["release"], "", fake.env);
  assert.notEqual(noOptions.status, 0);
  assert.match(noOptions.stderr, /Input closed before the prompt was answered/);
  const missing = runCli(repository, ["release", "--publish-version", "2.3.4"], "", fake.env);
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /Input closed before the prompt was answered/);
  const missingSourceBranch = runCli(repository, ["release", "--pr", "42", "--publish-version", "2.3.4"], "", fake.env);
  assert.notEqual(missingSourceBranch.status, 0);
  assert.match(missingSourceBranch.stderr, /Input closed before the prompt was answered/);
  const mixed = runCli(directory, [
    "release", "--pr", "42", "--source-branch", "main", "--base-version", "2.3.3", "--publish-version", "2.3.4"
  ], "", fake.env);
  assert.notEqual(mixed.status, 0);
  assert.match(mixed.stderr, /not both/);
  const zeroVersion = runCli(repository, [
    "release", "--pr", "42", "--source-branch", "main", "--publish-version", "0.0.0"
  ], "", fake.env);
  assert.notEqual(zeroVersion.status, 0);
  assert.match(zeroVersion.stderr, /greater than 0\.0\.0/);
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
  assert.match(help.stdout, /release --pr <upstream-pr-number>/);
  assert.match(help.stdout, /release --base-version/);
  assert.match(help.stdout, /GitHub Copilot agent task/);
  assert.match(help.stdout, /setup-npm-fork-for-publishing trust/);
  const invalid = runCli(directory, ["unknown"], "", fake.env);
  assert.notEqual(invalid.status, 0);
  assert.match(invalid.stderr, /Unknown command/);
});
