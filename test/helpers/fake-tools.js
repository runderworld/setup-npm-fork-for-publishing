import { chmod, mkdir, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";

const fakeGhSource = String.raw`#!/usr/bin/env node
const { appendFileSync, existsSync, writeFileSync } = require("node:fs");
const { spawnSync } = require("node:child_process");

const args = process.argv.slice(2);
const [group, subcommand, ...rest] = args;
const record = (command, values) => appendFileSync(process.env.FAKE_CALLS, JSON.stringify({ command, args: values }) + "\n");
record("gh", args);
const fail = () => process.exit(1);
const print = (value) => { console.log(value); process.exit(0); };
const marker = process.env.FAKE_FORK_MARKER;

if (args.length === 1 && args[0] === "--version") print("gh version " + (process.env.FAKE_GH_VERSION || "2.103.3"));
if (group === "auth" && subcommand === "status") process.exit(0);
if (group === "api" && subcommand === "user") {
  const query = rest[1];
  if (query === ".login") print("runderworld");
  if (query === ".id") print("12345");
}
if (group === "api" && subcommand === "repos/upstream/project") {
  if (rest[1] === ".default_branch") print("main");
}
if (group === "api" && subcommand === "repos/upstream/project/pulls/42") {
  print(process.env.FAKE_PULL_JSON);
}
if (group === "api" && subcommand === "repos/runderworld/project") {
  const query = rest[1];
  if (query === ".parent.full_name") {
    if (existsSync(marker)) print(process.env.FAKE_PARENT ?? "upstream/project");
    if (process.env.FAKE_EXISTING_FORK === "1") print(process.env.FAKE_PARENT ?? "upstream/project");
    fail();
  }
  if (query === ".full_name") {
    if (existsSync(marker) || process.env.FAKE_EXISTING_FORK === "1") print("runderworld/project");
    fail();
  }
  if (query === ".default_branch") print("main");
}
if (group === "repo" && subcommand === "fork") {
  writeFileSync(marker, "created");
  process.exit(0);
}
if (group === "repo" && subcommand === "clone") {
  const result = spawnSync("git", ["clone", process.env.FAKE_FORK_BARE, rest[1]], { stdio: "inherit" });
  process.exit(result.status ?? 1);
}
if (group === "agent-task" && subcommand === "create") print("https://github.com/runderworld/project/copilot/tasks/123");
if (group === "workflow" && subcommand === "run") {
  print(process.env.FAKE_NO_RUN_URL === "1"
    ? "Created workflow_dispatch event."
    : "https://github.com/runderworld/project/actions/runs/123");
}
if (group === "run" && subcommand === "watch") process.exit(0);
console.error("Unexpected fake gh call:", args.join(" "));
process.exit(2);
`;

const fakeNpmSource = String.raw`#!/usr/bin/env node
const { appendFileSync, readFileSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const args = process.argv.slice(2);
appendFileSync(process.env.FAKE_CALLS, JSON.stringify({ command: "npm", args }) + "\n");
if (args.length === 1 && args[0] === "--version") {
  console.log("11.21.3");
  process.exit(0);
}
if (args[0] === "version" && args[2] === "--no-git-tag-version" && args[3] === "--ignore-scripts") {
  const file = join(process.cwd(), "package.json");
  const manifest = JSON.parse(readFileSync(file, "utf8"));
  manifest.version = args[1];
  writeFileSync(file, JSON.stringify(manifest, null, 2) + "\n");
  console.log("v" + args[1]);
  process.exit(0);
}
console.error("Unexpected fake npm call:", args.join(" "));
process.exit(2);
`;

const fakeNpxSource = String.raw`#!/usr/bin/env node
const { appendFileSync } = require("node:fs");
const args = process.argv.slice(2);
appendFileSync(process.env.FAKE_CALLS, JSON.stringify({ command: "npx", args }) + "\n");
process.exit(Number(process.env.FAKE_NPX_EXIT ?? 0));
`;

export async function makeFakeTools(directory, options = {}) {
  const bin = join(directory, "fake-bin");
  await mkdir(bin, { recursive: true });
  for (const [name, source] of [
    ["gh", fakeGhSource],
    ["npm", fakeNpmSource],
    ["npx", fakeNpxSource]
  ]) {
    const file = join(bin, name);
    await writeFile(file, source, "utf8");
    await chmod(file, 0o755);
  }
  return {
    env: {
      PATH: [bin, process.env.TEST_NODE_BIN, process.env.PATH].filter(Boolean).join(delimiter),
      FAKE_CALLS: join(directory, "calls.jsonl"),
      FAKE_FORK_MARKER: join(directory, "fork-created"),
      FAKE_FORK_BARE: options.forkBare ?? "",
      FAKE_EXISTING_FORK: options.existingFork ? "1" : "0",
      FAKE_PARENT: options.parent ?? "upstream/project",
      FAKE_PULL_JSON: JSON.stringify(options.pullRequest ?? {}),
      FAKE_GH_VERSION: options.ghVersion ?? "2.103.3",
      FAKE_NO_RUN_URL: options.noRunUrl ? "1" : "0",
      FAKE_NPX_EXIT: String(options.npxExit ?? 0)
    }
  };
}

export function readCallsSync(path, readFileSync) {
  return readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
}
