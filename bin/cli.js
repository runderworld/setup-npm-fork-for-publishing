#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, basename, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import {
  compareVersions,
  normalizePackageDirectory,
  parseMajorBranchMap,
  selectTestScript,
  validatePackageName,
  validateRepoSlug
} from "../lib/validation.js";
import {
  configPath,
  createConfig,
  instructionsMarker,
  renderCopilotInstructions,
  renderPublishWorkflow,
  workflowPath
} from "../lib/templates.js";

const HELPER_VERSION = "2.3.1";

function execute(command, args, options = {}) {
  const capture = options.capture === true;
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    encoding: "utf8",
    stdio: capture ? ["ignore", "pipe", "pipe"] : "inherit"
  });
  if (result.error) throw new Error(`Could not run ${command}: ${result.error.message}`);
  if (result.status !== 0) {
    const detail = capture ? result.stderr.trim() : "";
    throw new Error(`${command} exited with status ${result.status}${detail ? `: ${detail}` : ""}`);
  }
  return capture ? result.stdout.trim() : "";
}

function tryExecute(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"]
  });
  if (result.error || result.status !== 0) return null;
  return result.stdout.trim();
}

function parseVersion(value) {
  const parts = value.split(".").map(Number);
  if (parts.length !== 3 || parts.some((part) => !Number.isInteger(part))) {
    throw new Error(`Could not parse tool version: ${value}`);
  }
  return parts;
}

function checkPrerequisites({ npmRequired = true } = {}) {
  const nodeVersion = process.versions.node;
  if (compareVersions(nodeVersion.split("-")[0].split(".").slice(0, 3).join("."), "22.14.0") < 0) {
    throw new Error(`Node.js >=22.14.0 is required (found ${nodeVersion}).`);
  }
  execute("gh", ["auth", "status"], { capture: true });
  if (npmRequired) {
    const npmVersion = execute("npm", ["--version"], { capture: true });
    const [major, minor] = parseVersion(npmVersion);
    if (major < 11 || (major === 11 && minor < 15)) {
      throw new Error(`npm >=11.15.0 is required for trusted publishing (found ${npmVersion}).`);
    }
  }
}

function prompt(question, defaultValue = "") {
  const suffix = defaultValue ? ` [${defaultValue}]` : "";
  stdout.write(`${question}${suffix}: `);
  if (promptAnswers.length) {
    const answer = promptAnswers.shift();
    return Promise.resolve(answer.trim() || defaultValue);
  }
  return new Promise((resolveAnswer, rejectAnswer) => {
    promptWaiter = resolveAnswer;
    if (inputClosed) {
      promptWaiter = null;
      rejectAnswer(new Error("Input closed before the prompt was answered."));
      return;
    }
    promptRejecter = rejectAnswer;
  }).then((answer) => answer.trim() || defaultValue);
}

async function askRequired(question, defaultValue, validate) {
  while (true) {
    const value = await prompt(question, defaultValue);
    try {
      return validate(value);
    } catch (error) {
      console.error(error.message);
    }
  }
}

async function confirm(question, defaultValue = false) {
  const hint = defaultValue ? "Y/n" : "y/N";
  const answer = (await prompt(`${question} (${hint})`)).toLowerCase();
  if (!answer) return defaultValue;
  return answer === "y" || answer === "yes";
}

function readConfigFile(repoPath) {
  return readFile(join(repoPath, configPath), "utf8").then((value) => JSON.parse(value));
}

function parseOptions(args) {
  const options = {};
  const allowed = new Set(["--base-version", "--publish-version"]);
  for (let index = 0; index < args.length; index += 1) {
    const key = args[index];
    if (!key.startsWith("--")) throw new Error(`Unexpected argument: ${key}`);
    if (!allowed.has(key)) throw new Error(`Unknown option: ${key}`);
    const value = args[index + 1];
    if (!value || value.startsWith("--")) throw new Error(`Missing value for ${key}`);
    if (Object.hasOwn(options, key)) throw new Error(`Option provided more than once: ${key}`);
    options[key] = value;
    index += 1;
  }
  return options;
}

async function waitForFork(upstream, fork) {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    const found = tryExecute("gh", ["api", `repos/${fork}`, "--jq", ".parent.full_name"]);
    if (found?.toLowerCase() === upstream.toLowerCase()) return;
    await new Promise((resolveWait) => setTimeout(resolveWait, 2000));
  }
  throw new Error(`Timed out waiting for ${fork} to become available as a fork of ${upstream}.`);
}

async function setup() {
  checkPrerequisites();
  const githubLogin = execute("gh", ["api", "user", "--jq", ".login"], { capture: true });
  const githubUserId = execute("gh", ["api", "user", "--jq", ".id"], { capture: true });

  const upstream = await askRequired("Upstream GitHub repository (owner/repo)", "", validateRepoSlug);
  execute("gh", ["api", `repos/${upstream}`, "--jq", ".default_branch"], { capture: true });
  const forkOwner = await askRequired("GitHub account or organization for the fork", githubLogin, (value) => {
    if (!/^[A-Za-z0-9_.-]+$/.test(value)) throw new Error("Enter a valid GitHub owner.");
    return value;
  });
  const upstreamName = upstream.split("/")[1];
  const forkName = await askRequired("Fork repository name", upstreamName, (value) => {
    if (!/^[A-Za-z0-9_.-]+$/.test(value)) throw new Error("Enter a valid GitHub repository name.");
    return value;
  });
  const fork = validateRepoSlug(`${forkOwner}/${forkName}`);
  const npmDefault = `@${forkOwner.toLowerCase()}/${forkName.toLowerCase()}`;
  const npmPackage = await askRequired("Scoped npm package name", npmDefault, validatePackageName);
  const packageDirectory = await askRequired("Package directory within the repository", ".", normalizePackageDirectory);
  const branchMapRaw = await prompt("Upstream branch map (major=branch, comma-separated; optional)");
  const majorBranches = parseMajorBranchMap(branchMapRaw);
  const destinationInput = await prompt("Local clone directory", `../${forkName}-fork`);
  const destination = resolve(process.cwd(), destinationInput);

  const existingParent = tryExecute("gh", ["api", `repos/${fork}`, "--jq", ".parent.full_name"]);
  if (existingParent && existingParent.toLowerCase() !== upstream.toLowerCase()) {
    throw new Error(`${fork} already exists and is not a fork of ${upstream}.`);
  }
  if (!existingParent && tryExecute("gh", ["api", `repos/${fork}`, "--jq", ".full_name"])) {
    throw new Error(`${fork} already exists but its upstream could not be verified.`);
  }
  try {
    await access(destination);
    throw new Error(`Local destination already exists: ${destination}`);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }

  console.log(`\nThis will create or use ${fork}, clone it to ${destination}, add the publishing workflow and Copilot instructions, then publish exactly one placeholder: ${npmPackage}@0.0.0 (no prerelease or additional placeholder).`);
  console.log("Trusted Publisher will be configured now. Its first successful OIDC publish must happen within 48 hours.");
  if (!await confirm("Continue with setup?", true)) return;

  if (!existingParent) {
    const forkArgs = ["repo", "fork", upstream, "--fork-name", forkName];
    if (forkOwner.toLowerCase() !== githubLogin.toLowerCase()) forkArgs.push("--org", forkOwner);
    execute("gh", forkArgs, { cwd: tmpdir() });
    await waitForFork(upstream, fork);
  }

  await mkdir(dirname(destination), { recursive: true });
  execute("gh", ["repo", "clone", fork, destination], { cwd: tmpdir() });
  if (!tryExecute("git", ["remote", "get-url", "upstream"], { cwd: destination })) {
    execute("git", ["remote", "add", "upstream", `https://github.com/${upstream}.git`], { cwd: destination });
  }

  const packagePath = join(destination, packageDirectory);
  const manifest = JSON.parse(await readFile(join(packagePath, "package.json"), "utf8"));
  const testScript = selectTestScript(manifest.scripts);
  const defaultBranch = execute("gh", ["api", `repos/${fork}`, "--jq", ".default_branch"], { capture: true });
  const config = createConfig({
    upstream,
    fork,
    npmPackage,
    defaultBranch,
    packageDirectory,
    testScript,
    majorBranches
  });

  for (const file of [workflowPath, configPath]) {
    try {
      await access(join(destination, file));
      throw new Error(`Refusing to overwrite existing file: ${file}`);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  const instructionsPath = join(destination, ".github", "copilot-instructions.md");
  let instructions = "";
  try {
    instructions = await readFile(instructionsPath, "utf8");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (instructions.includes(instructionsMarker)) {
    throw new Error("The generated Copilot instructions already exist; refusing to append a duplicate section.");
  }
  await mkdir(join(destination, ".github", "workflows"), { recursive: true });
  await writeFile(join(destination, workflowPath), renderPublishWorkflow(config, actionPins), "utf8");
  await writeFile(join(destination, configPath), `${JSON.stringify(config, null, 2)}\n`, "utf8");
  await writeFile(instructionsPath, `${instructions.trimEnd()}${instructions.trim() ? "\n\n" : ""}${renderCopilotInstructions(config)}`, "utf8");

  execute("git", ["add", workflowPath, configPath, ".github/copilot-instructions.md"], { cwd: destination });
  execute("git", [
    "-c", `user.name=${githubLogin}`,
    "-c", `user.email=${githubUserId}+${githubLogin}@users.noreply.github.com`,
    "commit", "-m", "ci: configure npm fork publishing"
  ], { cwd: destination });
  execute("git", ["push", "origin", `HEAD:${defaultBranch}`], { cwd: destination });

  console.log(`\nPublishing exactly one placeholder version: ${npmPackage}@0.0.0. No prerelease or additional placeholder version will be published.`);
  execute("npx", [
    "--yes",
    `setup-npm-trusted-publish@${HELPER_VERSION}`,
    npmPackage,
    "--package-version", "0.0.0",
    "--github.repo", fork,
    "--github.file", basename(config.workflow),
    "--mfa", "publish",
    "--ephemeral-auth"
  ], { cwd: destination });
  console.log(`\nSetup complete. The fork workflow is on ${fork}'s ${defaultBranch} branch.`);
  console.log("For a release, push a Copilot patch branch named copilot/release-<version>, then run the release command from the fork.");
  console.log("If the first release is delayed beyond 48 hours, the expired npm publisher must be revoked and recreated. The existing 0.0.0 placeholder will be reused.");
}

async function release(args) {
  checkPrerequisites();
  const options = parseOptions(args);
  if (!options["--base-version"] || !options["--publish-version"]) {
    throw new Error("Usage: setup-npm-fork-for-publishing release --base-version <version> --publish-version <version>");
  }
  const baseVersion = options["--base-version"];
  const version = options["--publish-version"];
  if (compareVersions(baseVersion, version) >= 0) {
    throw new Error("The new release version must be greater than the base version.");
  }

  const repoPath = process.cwd();
  const config = await readConfigFile(repoPath);
  validateRepoSlug(config.fork);
  validateRepoSlug(config.upstream);
  validatePackageName(config.npmPackage);
  const branch = `${config.releaseBranchPrefix}${version}`;
  execute("git", ["fetch", "--no-tags", "origin", branch], { cwd: repoPath });

  const packageFile = config.packageDirectory === "." ? "package.json" : `${config.packageDirectory}/package.json`;
  const manifestText = execute("git", ["show", `FETCH_HEAD:${packageFile}`], { cwd: repoPath, capture: true });
  const manifest = JSON.parse(manifestText);
  if (manifest.version !== version) {
    throw new Error(`The package on origin/${branch} has version ${manifest.version}; expected ${version}.`);
  }

  console.log(`\nReady to publish ${config.npmPackage}@${version} through the preconfigured Trusted Publisher.`);
  console.log("If npm's 48-hour first-publish window expired, recreate the publisher before running this command.");
  if (!await confirm("Dispatch the publish workflow now?", true)) return;
  const output = execute("gh", [
    "workflow", "run", basename(config.workflow),
    "--repo", config.fork,
    "--ref", config.defaultBranch,
    "--field", `base_version=${baseVersion}`,
    "--field", `version=${version}`
  ], { cwd: repoPath, capture: true });
  console.log(output);
  const runId = /\/actions\/runs\/(\d+)/.exec(output)?.[1];
  if (!runId) {
    console.log("The workflow was dispatched. Check GitHub Actions for its result.");
    return;
  }
  execute("gh", ["run", "watch", runId, "--repo", config.fork, "--exit-status"], { cwd: repoPath });
  console.log(`Published ${config.npmPackage}@${version} if all workflow checks passed.`);
}

async function renewTrust() {
  checkPrerequisites();
  const config = await readConfigFile(process.cwd());
  validateRepoSlug(config.fork);
  validatePackageName(config.npmPackage);
  console.log(`\nThis will configure Trusted Publisher for ${config.fork} / ${basename(config.workflow)}.`);
  console.log(`The existing ${config.npmPackage}@0.0.0 placeholder will not be republished.`);
  console.log("If an expired publisher is still listed, revoke it first with npm trust revoke and its trust ID.");
  if (!await confirm("Configure Trusted Publisher now?", true)) return;
  execute("npx", [
    "--yes",
    `setup-npm-trusted-publish@${HELPER_VERSION}`,
    config.npmPackage,
    "--package-version", "0.0.0",
    "--github.repo", config.fork,
    "--github.file", basename(config.workflow),
    "--mfa", "publish",
    "--ephemeral-auth"
  ], { cwd: process.cwd() });
}

function printHelp() {
  console.log(`setup-npm-fork-for-publishing

Usage:
  npx @runderworld/setup-npm-fork-for-publishing setup
  npx @runderworld/setup-npm-fork-for-publishing trust
  npx @runderworld/setup-npm-fork-for-publishing release --base-version <version> --publish-version <version>

The setup flow creates/configures a GitHub fork, publishes only the npm placeholder version 0.0.0, and immediately configures Trusted Publishing.
The first successful OIDC publish must happen within 48 hours. Use "trust" after revoking an expired publisher.
`);
}

const actionPins = {
  checkout: "11bd71901bbe5b1630ceea73d27597364c9af683",
  setupNode: "49933ea5288caeca8642d1e84afbd3f7d6820020",
  uploadArtifact: "ea165f8d65b6e75b540449e92b4886f43607fa02",
  downloadArtifact: "d3f86a106a0bac45b974a628896c90dbdf5c8093"
};
const rl = createInterface({ input: stdin, output: stdout });
const promptAnswers = [];
let promptWaiter = null;
let promptRejecter = null;
let inputClosed = false;
rl.on("line", (answer) => {
  if (promptWaiter) {
    const resolveAnswer = promptWaiter;
    promptWaiter = null;
    promptRejecter = null;
    resolveAnswer(answer);
  } else {
    promptAnswers.push(answer);
  }
});
rl.on("close", () => {
  inputClosed = true;
  if (promptRejecter) {
    promptRejecter(new Error("Input closed before the prompt was answered."));
    promptWaiter = null;
    promptRejecter = null;
  }
});

try {
  const [command, ...args] = process.argv.slice(2);
  if (!command || command === "setup") await setup();
  else if (command === "release") await release(args);
  else if (command === "trust") await renewTrust();
  else if (command === "--help" || command === "-h") printHelp();
  else throw new Error(`Unknown command: ${command}. Run with --help for usage.`);
} catch (error) {
  console.error(`Error: ${error.message}`);
  process.exitCode = 1;
} finally {
  rl.close();
}
