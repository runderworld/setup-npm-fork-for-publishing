const packageNamePattern = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;
const repoSlugPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const stableVersionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

export function parseStableVersion(value) {
  const match = stableVersionPattern.exec(String(value));
  if (!match) {
    throw new Error(`Expected a stable semantic version in major.minor.patch form: ${value}`);
  }
  return match.slice(1).map(BigInt);
}

export function compareVersions(left, right) {
  const a = parseStableVersion(left);
  const b = parseStableVersion(right);
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) return a[index] < b[index] ? -1 : 1;
  }
  return 0;
}

export function validatePackageName(value) {
  if (!packageNamePattern.test(value)) {
    throw new Error(`Invalid npm package name: ${value}`);
  }
  return value;
}

export function validateRepoSlug(value) {
  if (!repoSlugPattern.test(value)) {
    throw new Error(`Expected a GitHub repository in owner/repo form: ${value}`);
  }
  return value;
}

export function normalizePackageDirectory(value) {
  const normalized = String(value).trim().replaceAll("\\", "/");
  if (!normalized || normalized === ".") return ".";
  if (normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized)) {
    throw new Error("Package directory must be relative to the repository root.");
  }
  const parts = normalized.split("/");
  if (parts.some((part) => !part || part === "." || part === ".." || !/^[A-Za-z0-9._-]+$/.test(part))) {
    throw new Error("Package directory may contain only simple relative path segments.");
  }
  return parts.join("/");
}

export function parseMajorBranchMap(value) {
  if (!String(value).trim()) return {};
  const entries = String(value).split(",");
  const result = {};
  for (const entry of entries) {
    const match = /^\s*([1-9]\d*)\s*=\s*([A-Za-z0-9._/-]+)\s*$/.exec(entry);
    if (!match || match[2].includes("..")) {
      throw new Error(`Invalid major-to-branch entry: ${entry}. Use entries like 2=2.x,4=master.`);
    }
    if (Object.hasOwn(result, match[1])) {
      throw new Error(`Duplicate major version in branch map: ${match[1]}`);
    }
    result[match[1]] = match[2];
  }
  return result;
}

export function selectTestScript(scripts = {}) {
  if (scripts["test:ci"]) return "test:ci";
  if (scripts.test) return "test";
  throw new Error("No npm test script was found. Add a test or test:ci script before setup.");
}
