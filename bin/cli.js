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

function checkCopilotAgentSupport() {
  const output = execute("gh", ["--version"], { capture: true });
  const version = /\bgh version (\d+\.\d+\.\d+)/.exec(output)?.[1];
  if (!version || compareVersions(version, "2.80.0") < 0) {
    throw new Error(`GitHub CLI >=2.80.0 is required for automatic Copilot backport tasks (found ${version ?? "an unknown version"}).`);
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
  const allowed = new Set(["--base-version", "--publish-version", "--pr", "--source-branch", "--source-tag"]);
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
  console.log("To release an upstream PR, run the release command from the fork with its PR number, source branch, and publish version.");
  console.log("If the first release is delayed beyond 48 hours, the expired npm publisher must be revoked and recreated. The existing 0.0.0 placeholder will be reused.");
}

async function release(args) {
  checkPrerequisites();
  let options = parseOptions(args);
  const repoPath = process.cwd();
  const hasPreparedBranchOptions = options["--base-version"] !== undefined;
  let hasPullRequestOptions = options["--pr"] !== undefined || options["--source-branch"] !== undefined || options["--source-tag"] !== undefined;
  let config;
  if (options["--source-branch"] && options["--source-tag"]) {
    throw new Error("Use either --source-branch or --source-tag, not both.");
  }
  if (hasPreparedBranchOptions && hasPullRequestOptions) {
    throw new Error("Use either --base-version or the --pr/--source-branch options, not both.");
  }
  if (!hasPreparedBranchOptions) {
    config = await readConfigFile(repoPath);
    validateRepoSlug(config.fork);
    validateRepoSlug(config.upstream);
    validatePackageName(config.npmPackage);
    if (!hasPullRequestOptions) {
      console.log(`\nPrepare a release from an upstream pull request in ${config.upstream}.`);
    }
    if (!options["--pr"]) {
      options["--pr"] = await askRequired("Upstream pull request number", "", (value) => {
        if (!/^[1-9]\d*$/.test(value)) throw new Error("Enter a positive pull request number.");
        return value;
      });
      hasPullRequestOptions = true;
    }
    if (!options["--source-branch"] && !options["--source-tag"]) {
      const branches = Object.values(config.majorBranches ?? {});
      if (branches.length) console.log(`Configured upstream branches: ${branches.join(", ")}`);
      const defaultBranch = branches.length === 1 ? branches[0] : "";
      const source = await askRequired("Upstream source branch or tag", defaultBranch, (value) => {
        execute("git", ["check-ref-format", `refs/heads/${value}`], { cwd: repoPath, capture: true });
        const refs = execute("git", [
          "ls-remote", "--refs", "upstream", `refs/heads/${value}`, `refs/tags/${value}`
        ], { cwd: repoPath, capture: true }).split(/\r?\n/).filter(Boolean);
        if (refs.length === 0) throw new Error(`No upstream branch or tag named ${value} was found.`);
        if (refs.length > 1) throw new Error(`Both an upstream branch and tag are named ${value}; use --source-branch or --source-tag.`);
        return { name: value, tag: refs[0].endsWith(`\trefs/tags/${value}`) };
      });
      options[source.tag ? "--source-tag" : "--source-branch"] = source.name;
    }
    if (!options["--publish-version"]) {
      options["--publish-version"] = await askRequired("Stable version to publish", "", (value) => {
        if (compareVersions("0.0.0", value) >= 0) {
          throw new Error("Enter a stable version greater than 0.0.0.");
        }
        return value;
      });
    }
  }

  const version = options["--publish-version"];
  if (!version) {
    throw new Error("Usage: release --pr <upstream-pr-number> --source-branch <branch> --publish-version <version>");
  }

  hasPullRequestOptions = options["--pr"] !== undefined || options["--source-branch"] !== undefined || options["--source-tag"] !== undefined;
  if (hasPreparedBranchOptions && hasPullRequestOptions) {
    throw new Error("Use either --base-version or the --pr/--source-branch options, not both.");
  }
  if (hasPullRequestOptions) {
    if (compareVersions("0.0.0", version) >= 0) {
      throw new Error("The requested publish version must be a stable version greater than 0.0.0.");
    }
    config ??= await readConfigFile(repoPath);
    validateRepoSlug(config.fork);
    validateRepoSlug(config.upstream);
    validatePackageName(config.npmPackage);
    const baseVersion = await preparePullRequestRelease({
      config,
      pullRequestNumber: options["--pr"],
      sourceBranch: options["--source-branch"] ?? options["--source-tag"],
      sourceKind: options["--source-tag"] ? "tag" : "branch",
      version,
      repoPath
    });
    if (baseVersion === null) return;
    await dispatchPublish(config, baseVersion, version, repoPath);
    return;
  }

  const baseVersion = options["--base-version"];
  if (!baseVersion) {
    throw new Error("Usage: setup-npm-fork-for-publishing release --pr <upstream-pr-number> --source-branch <branch> --publish-version <version>");
  }
  if (compareVersions(baseVersion, version) >= 0) {
    throw new Error("The new release version must be greater than the base version.");
  }
  config = await readConfigFile(repoPath);
  validateRepoSlug(config.fork);
  validateRepoSlug(config.upstream);
  validatePackageName(config.npmPackage);
  const branch = `${config.releaseBranchPrefix}${version}`;
  execute("git", ["fetch", "--no-tags", "origin", branch], { cwd: repoPath });

  const packageFile = packageFilePath(config);
  const manifestText = execute("git", ["show", `FETCH_HEAD:${packageFile}`], { cwd: repoPath, capture: true });
  const manifest = JSON.parse(manifestText);
  if (manifest.version !== version) {
    throw new Error(`The package on origin/${branch} has version ${manifest.version}; expected ${version}.`);
  }
  await dispatchPublish(config, baseVersion, version, repoPath);
}

function packageFilePath(config) {
  const packageDirectory = normalizePackageDirectory(config.packageDirectory);
  return packageDirectory === "." ? "package.json" : `${packageDirectory}/package.json`;
}

async function preparePullRequestRelease({ config, pullRequestNumber, sourceBranch, sourceKind, version, repoPath }) {
  if (!/^[1-9]\d*$/.test(pullRequestNumber)) {
    throw new Error(`Invalid upstream pull request number: ${pullRequestNumber}`);
  }
  execute("git", ["check-ref-format", `refs/${sourceKind === "tag" ? "tags" : "heads"}/${sourceBranch}`], { cwd: repoPath, capture: true });
  const status = execute("git", ["status", "--porcelain", "--untracked-files=all"], { cwd: repoPath, capture: true });
  if (status) throw new Error("Commit or remove local changes before preparing a PR release.");

  const releaseBranch = `${config.releaseBranchPrefix}${version}`;
  const hasLocalReleaseBranch = tryExecute("git", ["show-ref", "--verify", "--quiet", `refs/heads/${releaseBranch}`], { cwd: repoPath }) !== null;
  const expectedWorktreePath = resolve(dirname(repoPath), `${basename(repoPath)}-release-${version}`);
  const releaseWorktree = findWorktreeForBranch(repoPath, releaseBranch)
    ?? (hasLocalReleaseBranch ? findWorktreeAtPath(repoPath, expectedWorktreePath) : null);
  if (hasLocalReleaseBranch && !releaseWorktree) {
    throw new Error(`Local release branch already exists: ${releaseBranch}`);
  }
  if (tryExecute("git", ["ls-remote", "--exit-code", "--heads", "origin", `refs/heads/${releaseBranch}`], { cwd: repoPath })) {
    throw new Error(`Remote release branch already exists: origin/${releaseBranch}`);
  }
  const worktreePath = releaseWorktree ?? expectedWorktreePath;
  if (!releaseWorktree) {
    try {
      await access(worktreePath);
      throw new Error(`Release worktree path already exists: ${worktreePath}`);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }

  const pullRequest = JSON.parse(execute("gh", [
    "api", `repos/${config.upstream}/pulls/${pullRequestNumber}`
  ], { cwd: repoPath, capture: true }));
  const baseRef = pullRequest.base?.ref;
  const baseSha = pullRequest.base?.sha;
  const headSha = pullRequest.head?.sha;
  if (typeof baseRef !== "string" || !/^[0-9a-f]{40}$/i.test(baseSha ?? "") || !/^[0-9a-f]{40}$/i.test(headSha ?? "")) {
    throw new Error(`GitHub returned incomplete commit information for ${config.upstream}#${pullRequestNumber}.`);
  }
  execute("git", ["check-ref-format", "--branch", baseRef], { cwd: repoPath, capture: true });

  const pullRef = `refs/remotes/upstream/pull-${pullRequestNumber}`;
  const pullBaseRef = `refs/remotes/upstream/pull-${pullRequestNumber}-base`;
  const sourceRef = sourceKind === "tag"
    ? `refs/setup-npm-fork/source-tags/${sourceBranch}`
    : `refs/remotes/upstream/${sourceBranch}`;
  const remoteSourceRef = `refs/${sourceKind === "tag" ? "tags" : "heads"}/${sourceBranch}`;
  execute("git", ["fetch", "--no-tags", "upstream", `+${remoteSourceRef}:${sourceRef}`], { cwd: repoPath });
  const sourceCommit = execute("git", ["rev-parse", `${sourceRef}^{commit}`], { cwd: repoPath, capture: true });
  const mergeSha = pullRequest.merge_commit_sha;
  const alreadyIncluded = Boolean(pullRequest.merged_at && /^[0-9a-f]{40}$/i.test(mergeSha ?? "")
    && tryExecute("git", ["merge-base", "--is-ancestor", mergeSha, sourceCommit], { cwd: repoPath }) !== null);
  if (pullRequest.merged_at && sourceKind === "branch" && baseRef === sourceBranch && !alreadyIncluded) {
    if (!/^[0-9a-f]{40}$/i.test(mergeSha ?? "")) {
      throw new Error(`GitHub returned no merge commit for upstream PR ${pullRequestNumber}.`);
    }
    throw new Error(`The merge commit for upstream PR ${pullRequestNumber} is not present on upstream/${sourceBranch}.`);
  }
  if (!alreadyIncluded) {
    execute("git", ["fetch", "--no-tags", "upstream", `+refs/pull/${pullRequestNumber}/head:${pullRef}`], { cwd: repoPath });
    const baseToFetch = pullRequest.merged_at ? baseSha : `refs/heads/${baseRef}`;
    execute("git", ["fetch", "--no-tags", "upstream", `+${baseToFetch}:${pullBaseRef}`], { cwd: repoPath });
    const fetchedHead = execute("git", ["rev-parse", pullRef], { cwd: repoPath, capture: true });
    const fetchedBase = execute("git", ["rev-parse", pullBaseRef], { cwd: repoPath, capture: true });
    if (fetchedHead !== headSha || fetchedBase !== baseSha) {
      throw new Error(`Upstream PR ${pullRequestNumber} changed while it was being fetched. Run the command again.`);
    }
  }
  const packageFile = packageFilePath(config);
  const baseManifest = JSON.parse(execute("git", ["show", `${sourceRef}:${packageFile}`], { cwd: repoPath, capture: true }));
  const baseVersion = baseManifest.version;
  if (compareVersions(baseVersion, version) >= 0) {
    throw new Error(`The requested publish version ${version} must be greater than ${sourceBranch}'s package version ${baseVersion}.`);
  }

  if (releaseWorktree) {
    const rebaseInProgress = await hasRebaseInProgress(releaseWorktree);
    const unmergedFiles = execute("git", ["diff", "--name-only", "--diff-filter=U"], { cwd: releaseWorktree, capture: true });
    if (rebaseInProgress || unmergedFiles) {
      await writeBackportTask({
        worktreePath: releaseWorktree,
        config,
        pullRequestNumber,
        sourceBranch,
        version,
        baseVersion
      });
      console.log(`\nThe release worktree still has an unfinished rebase. Resolve it with your coding agent, then rerun this release command.`);
      console.log(`Agent worktree: ${releaseWorktree}`);
      return null;
    }
    const agentBackport = await readAgentBackportTask(releaseWorktree);
    if (agentBackport) {
      if (agentBackport.baseCommit !== sourceCommit) {
        throw new Error(`Upstream/${sourceBranch} changed after the Copilot task started. Review the source changes and start a new backport.`);
      }
      const agentRef = `refs/remotes/origin/${agentBackport.baseBranch}`;
      execute("git", ["fetch", "--no-tags", "origin", `+refs/heads/${agentBackport.baseBranch}:${agentRef}`], { cwd: repoPath });
      const agentCommit = execute("git", ["rev-parse", agentRef], { cwd: repoPath, capture: true });
      if (agentCommit === agentBackport.baseCommit) {
        console.log(`\nThe Copilot backport is not merged into ${config.fork}/${agentBackport.baseBranch} yet.`);
        console.log("Review and merge the agent's pull request, then rerun this same release command.");
        return null;
      }
      if (tryExecute("git", ["merge-base", "--is-ancestor", agentBackport.baseCommit, agentRef], { cwd: repoPath }) === null) {
        throw new Error(`The Copilot backport branch ${agentBackport.baseBranch} no longer descends from its recorded source commit.`);
      }
      const worktreeChanges = execute("git", ["status", "--porcelain", "--untracked-files=all"], { cwd: releaseWorktree, capture: true })
        .split(/\r?\n/)
        .filter((line) => line && !line.endsWith(" .copilot-backport-task.md"));
      if (worktreeChanges.length) {
        throw new Error(`The release worktree has local changes; review or remove them before syncing the merged Copilot backport: ${releaseWorktree}`);
      }
      execute("git", ["reset", "--hard", agentRef], { cwd: releaseWorktree });
      console.log(`\nFound the merged Copilot backport on ${config.fork}/${agentBackport.baseBranch}.`);
    }
    if (tryExecute("git", ["merge-base", "--is-ancestor", sourceRef, releaseBranch], { cwd: releaseWorktree }) === null) {
      throw new Error(`The reviewed release branch is not based on upstream/${sourceBranch}. Abort it and prepare the release again.`);
    }
    console.log(`\nFound the agent-prepared release worktree: ${releaseWorktree}`);
    if (!await confirm("Finalize, push, and offer to publish this reviewed release branch?", true)) return null;
    await finishReleaseBranch({ config, releaseBranch, version, baseVersion, worktreePath: releaseWorktree });
    return baseVersion;
  }

  console.log(`\nPreparing ${config.npmPackage}@${version} from ${config.upstream}#${pullRequestNumber}`);
  if (alreadyIncluded) {
    console.log(`Use upstream ${sourceKind} ${sourceBranch}; release worktree: ${worktreePath}.`);
  } else {
    console.log(`Rebase PR changes onto upstream/${sourceBranch}; release worktree: ${worktreePath}.`);
    console.log("If the rebase conflicts, the CLI will start a GitHub Copilot backport task for review.");
  }
  if (!await confirm("Start preparing this release?", true)) return null;

  execute("git", ["worktree", "add", "-b", releaseBranch, worktreePath, alreadyIncluded ? sourceRef : pullRef], { cwd: repoPath });
  if (alreadyIncluded) {
    console.log(`PR ${pullRequestNumber} is already merged into ${sourceBranch}; using that ${sourceKind} without replaying the PR commits.`);
  } else {
    const mergeBase = execute("git", ["merge-base", pullRef, baseSha], { cwd: repoPath, capture: true });
    try {
      execute("git", ["rebase", "--onto", sourceRef, mergeBase], { cwd: worktreePath });
    } catch (error) {
      checkCopilotAgentSupport();
      const baseCommit = sourceCommit;
      const agentBaseBranch = `copilot/backport-${version}`;
      const remoteAgentBranch = tryExecute("git", [
        "ls-remote", "--heads", "origin", `refs/heads/${agentBaseBranch}`
      ], { cwd: repoPath });
      if (remoteAgentBranch) {
        throw new Error(`Remote backport branch already exists: origin/${agentBaseBranch}`);
      }
      execute("git", ["rebase", "--abort"], { cwd: worktreePath });
      execute("git", ["reset", "--hard", sourceRef], { cwd: worktreePath });
      await writeBackportTask({
        worktreePath,
        config,
        pullRequestNumber,
        sourceBranch,
        version,
        baseVersion,
        agentBaseBranch,
        baseCommit
      });
      execute("git", ["push", "origin", `${sourceCommit}:refs/heads/${agentBaseBranch}`], { cwd: repoPath });
      const taskFile = join(worktreePath, ".copilot-backport-task.md");
      const taskResult = execute("gh", [
        "agent-task", "create", "--from-file", taskFile,
        "--repo", config.fork,
        "--base", agentBaseBranch
      ], { cwd: repoPath, capture: true });
      console.log(`\nThe PR does not rebase cleanly onto ${sourceBranch}; no publish workflow was dispatched.`);
      console.log(`GitHub Copilot is preparing the backport against ${config.fork}/${agentBaseBranch}.`);
      if (taskResult) console.log(taskResult);
      console.log("Review and merge its pull request, then rerun this same release command to finalize and publish.");
      return null;
    }
  }

  await finishReleaseBranch({ config, releaseBranch, version, baseVersion, worktreePath });
  return baseVersion;
}

function findWorktreeForBranch(repoPath, branch) {
  return listWorktrees(repoPath).find((worktree) => worktree.branch === `refs/heads/${branch}`)?.path ?? null;
}

function findWorktreeAtPath(repoPath, worktreePath) {
  return listWorktrees(repoPath).find((worktree) => worktree.path === worktreePath)?.path ?? null;
}

function listWorktrees(repoPath) {
  const output = execute("git", ["worktree", "list", "--porcelain"], { cwd: repoPath, capture: true });
  const worktrees = [];
  let current = null;
  for (const line of output.split(/\r?\n/)) {
    if (line.startsWith("worktree ")) {
      if (current) worktrees.push(current);
      current = { path: line.slice("worktree ".length), branch: null };
    } else if (current && line.startsWith("branch ")) {
      current.branch = line.slice("branch ".length);
    }
  }
  if (current) worktrees.push(current);
  return worktrees;
}

async function hasRebaseInProgress(worktreePath) {
  for (const state of ["rebase-merge", "rebase-apply"]) {
    const gitPath = execute("git", ["rev-parse", "--git-path", state], { cwd: worktreePath, capture: true });
    try {
      await access(resolve(worktreePath, gitPath));
      return true;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  return false;
}

async function writeBackportTask({
  worktreePath,
  config,
  pullRequestNumber,
  sourceBranch,
  version,
  baseVersion,
  agentBaseBranch,
  baseCommit
}) {
  const taskFile = join(worktreePath, ".copilot-backport-task.md");
  const taskMetadata = agentBaseBranch && baseCommit
    ? `<!-- copilot-backport-base: ${agentBaseBranch} ${baseCommit} -->\n\n`
    : "";
  const task = `${taskMetadata}# Backport upstream pull request ${pullRequestNumber}

Backport the behavior of https://github.com/${config.upstream}/pull/${pullRequestNumber} onto the \`${sourceBranch}\` release line. The target release version is \`${version}\`; its base package version is \`${baseVersion}\`.

Inspect the upstream PR's commits and diff, then resolve the conflict or implement the equivalent fix appropriate for this older branch. Preserve the target branch's existing APIs and compatibility. Add or adjust focused tests and run the project's \`${config.testScript}\` test script.

Do not change the package version, publish, or make unrelated changes. Open a pull request targeting \`${agentBaseBranch ?? config.releaseBranchPrefix + version}\` so the result can be reviewed and merged. After merging, rerun the original release command from the configured fork repository; it will finalize and push \`${config.releaseBranchPrefix}${version}\`, then ask before dispatching publication.
`;
  try {
    await access(taskFile);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    await writeFile(taskFile, task, "utf8");
  }
}

async function readAgentBackportTask(worktreePath) {
  const taskFile = join(worktreePath, ".copilot-backport-task.md");
  let task;
  try {
    task = await readFile(taskFile, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  const match = /^<!-- copilot-backport-base: ([^\s]+) ([0-9a-f]{40}) -->$/m.exec(task);
  return match ? { baseBranch: match[1], baseCommit: match[2] } : null;
}

async function finishReleaseBranch({ config, releaseBranch, version, baseVersion, worktreePath }) {
  const packageDirectory = config.packageDirectory === "." ? worktreePath : join(worktreePath, config.packageDirectory);
  execute("npm", ["version", version, "--no-git-tag-version", "--ignore-scripts", "--allow-same-version"], { cwd: packageDirectory });
  execute("git", ["add", "-A", "--", ".", ":(exclude).copilot-backport-task.md"], { cwd: worktreePath });
  if (tryExecute("git", ["diff", "--cached", "--quiet"], { cwd: worktreePath }) === null) {
    const githubLogin = execute("gh", ["api", "user", "--jq", ".login"], { cwd: worktreePath, capture: true });
    const githubUserId = execute("gh", ["api", "user", "--jq", ".id"], { cwd: worktreePath, capture: true });
    execute("git", [
      "-c", `user.name=${githubLogin}`,
      "-c", `user.email=${githubUserId}+${githubLogin}@users.noreply.github.com`,
      "commit", "-m", `chore: prepare ${version} release`
    ], { cwd: worktreePath });
  }
  execute("git", ["push", "origin", `HEAD:refs/heads/${releaseBranch}`], { cwd: worktreePath });
  console.log(`Release branch pushed: ${releaseBranch}. Worktree: ${worktreePath}`);
}

async function dispatchPublish(config, baseVersion, version, repoPath) {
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

Run without a command to choose an action and be guided through it.

Usage:
  npx @runderworld/setup-npm-fork-for-publishing
  npx @runderworld/setup-npm-fork-for-publishing setup
  npx @runderworld/setup-npm-fork-for-publishing trust
  npx @runderworld/setup-npm-fork-for-publishing release --pr <upstream-pr-number> --source-branch <branch> --publish-version <version>
  npx @runderworld/setup-npm-fork-for-publishing release --pr <upstream-pr-number> --source-tag <tag> --publish-version <version>
  npx @runderworld/setup-npm-fork-for-publishing release
  npx @runderworld/setup-npm-fork-for-publishing release --base-version <version> --publish-version <version>

The PR release flow rebases an upstream PR onto the chosen upstream branch or tag and sets the requested version.
If rebasing conflicts, it starts a GitHub Copilot agent task; review and merge its pull request, then rerun the command.
The flow pushes a release branch and asks before dispatching the publish workflow.
The prepared-branch release form remains available for an already-created release branch.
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
async function chooseCommand() {
  console.log(`\nWhat would you like to do?
  1. Prepare and publish a release
  2. Set up a fork for publishing
  3. Renew an expired Trusted Publisher
  0. Exit`);
  const choices = { "1": "release", "2": "setup", "3": "trust", "0": "exit" };
  return askRequired("Choose a command", "", (value) => {
    if (!Object.hasOwn(choices, value)) throw new Error("Choose 1, 2, 3, or 0.");
    return choices[value];
  });
}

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
  if (!command) {
    const selectedCommand = await chooseCommand();
    if (selectedCommand === "setup") await setup();
    else if (selectedCommand === "release") await release([]);
    else if (selectedCommand === "trust") await renewTrust();
  } else if (command === "setup") await setup();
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
