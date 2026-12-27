// src/index.ts
import { spawn } from "node:child_process";
import { existsSync as existsSync2, readFileSync as readFileSync2 } from "node:fs";
import { homedir as homedir2 } from "node:os";
import { dirname as dirname2, join as join2, resolve as resolve2 } from "node:path";
import Schema from "@deepseek-ai/schemastery";

// src/types.ts
var OFFICIAL_REGISTRY = "https://registry.npmjs.org/";
var DOMESTIC_REGISTRY = "https://registry.npmmirror.com/";
var PLUGIN_NAME = "dsh-plugins-update";
var OFFICIAL_PACKAGE_PREFIX = "@deepseek-ai/";
var UPDATER_REQUEST_HEADER = "x-dsh-updater";
var CHECK_PATH = "/api/dsh-plugins-update/check";
var CHECK_ALL_PATH = "/api/dsh-plugins-update/check-all";
var UPDATE_PATH = "/api/dsh-plugins-update/update";
var ERROR_CODES = {
  invalidPackageName: "invalid-package-name",
  invalidTargetVersion: "invalid-target-version",
  officialPlugin: "official-plugin",
  notInstalled: "not-installed",
  profileNotFound: "profile-not-found",
  installInProgress: "install-in-progress",
  offline: "offline",
  installFailed: "install-failed",
  timeout: "timeout",
  verificationFailed: "verification-failed",
  rollbackFailed: "rollback-failed",
  unsafeRegistry: "unsafe-registry",
  forbidden: "forbidden",
  unknown: "unknown"
};
function isOfficialPackageName(packageName) {
  return typeof packageName === "string" && packageName.startsWith(OFFICIAL_PACKAGE_PREFIX);
}
function isDisallowedHost(hostname, blockPrivateNetworks = false) {
  let host = String(hostname || "").trim().replace(/^\[|\]$/g, "").replace(/\.+$/, "").toLowerCase();
  if (!host) return true;
  if (!host.includes(":")) {
    try {
      const canonical = new URL(`https://${host}`).hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "").toLowerCase();
      if (canonical) host = canonical;
    } catch {
    }
  }
  const zoneIdx = host.indexOf("%");
  if (zoneIdx >= 0) host = host.slice(0, zoneIdx);
  if (!host) return true;
  if (host === "localhost" || host.endsWith(".localhost") || host === "0.0.0.0" || host === "::" || host === "::1" || host === "::ffff:0:0" || host === "metadata.google.internal" || host === "metadata.goog" || host === "100.100.100.200") {
    return true;
  }
  let ipv4 = /^\d+\.\d+\.\d+\.\d+$/.test(host) ? host : "";
  if (!ipv4) {
    const dottedMapped = host.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
    if (dottedMapped) {
      ipv4 = dottedMapped[1];
    } else {
      const hexMapped = host.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
      if (hexMapped) {
        const hi = Number.parseInt(hexMapped[1], 16);
        const lo = Number.parseInt(hexMapped[2], 16);
        ipv4 = `${hi >> 8 & 255}.${hi & 255}.${lo >> 8 & 255}.${lo & 255}`;
      }
    }
  }
  if (ipv4) {
    const parts = ipv4.split(".").map((n) => Number.parseInt(n, 10));
    if (parts.length === 4 && parts.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) {
      const [a, b, c, d] = parts;
      if (a === 0 || a === 127) return true;
      if (a === 169 && b === 254) return true;
      if (a === 100 && b === 100 && c === 100 && d === 200) return true;
      if (blockPrivateNetworks) {
        if (a === 10) return true;
        if (a === 172 && b >= 16 && b <= 31) return true;
        if (a === 192 && b === 168) return true;
        if (a === 100 && b >= 64 && b <= 127) return true;
      }
      return false;
    }
  }
  if (/^fe[89ab][0-9a-f]?:/i.test(host)) return true;
  if (/^::0*1$/.test(host) || /^0+:0+:0+:0+:0+:0+:0+:[01]$/.test(host)) return true;
  if (blockPrivateNetworks && /^f[cd][0-9a-f]{2}:/i.test(host)) return true;
  return false;
}
function normalizeRegistryUrl(url) {
  if (typeof url !== "string") return null;
  const trimmed = url.trim();
  if (!trimmed) return null;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  if (parsed.username || parsed.password) return null;
  if (isDisallowedHost(parsed.hostname)) return null;
  if (!parsed.pathname.endsWith("/")) parsed.pathname += "/";
  parsed.hash = "";
  parsed.search = "";
  return parsed.href;
}
function resolveConfiguredRegistry(registry) {
  const trimmed = typeof registry === "string" ? registry.trim() : "";
  if (!trimmed || trimmed === "npmjs" || trimmed === "auto") {
    return { kind: "official", url: OFFICIAL_REGISTRY, valid: true };
  }
  if (trimmed === "npmmirror") {
    return { kind: "mirror", url: DOMESTIC_REGISTRY, valid: true };
  }
  const normalized = normalizeRegistryUrl(trimmed);
  if (!normalized) {
    return { kind: "custom", url: trimmed, valid: false };
  }
  if (normalized === OFFICIAL_REGISTRY) {
    return { kind: "official", url: normalized, valid: true };
  }
  if (normalized === DOMESTIC_REGISTRY) {
    return { kind: "mirror", url: normalized, valid: true };
  }
  return { kind: "custom", url: normalized, valid: true };
}
function parseSemver(input) {
  const match = String(input || "").trim().replace(/^[v^~]/, "").match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/);
  if (!match) return null;
  return {
    core: [Number(match[1]), Number(match[2]), Number(match[3])],
    prerelease: match[4] ? match[4].split(".") : []
  };
}
function compareNaturalVersionTokens(left, right) {
  const cleanLeft = String(left || "").trim().replace(/^[v^~]/, "");
  const cleanRight = String(right || "").trim().replace(/^[v^~]/, "");
  if (cleanLeft === cleanRight) return 0;
  const aTokens = cleanLeft.split(/[.-]+/).filter(Boolean);
  const bTokens = cleanRight.split(/[.-]+/).filter(Boolean);
  const len = Math.max(aTokens.length, bTokens.length);
  for (let i = 0; i < len; i++) {
    const x = aTokens[i];
    const y = bTokens[i];
    if (x === void 0) return -1;
    if (y === void 0) return 1;
    const nx = /^\d+$/.test(x);
    const ny = /^\d+$/.test(y);
    if (nx && ny) {
      const diff = Number(x) - Number(y);
      if (diff !== 0) return diff > 0 ? 1 : -1;
    } else if (x !== y) {
      return x > y ? 1 : -1;
    }
  }
  return 0;
}
function compareSemver(left, right) {
  const a = parseSemver(left);
  const b = parseSemver(right);
  if (!a || !b) return compareNaturalVersionTokens(left, right);
  for (let i = 0; i < 3; i++) {
    if (a.core[i] !== b.core[i]) return a.core[i] > b.core[i] ? 1 : -1;
  }
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0;
  if (a.prerelease.length === 0) return 1;
  if (b.prerelease.length === 0) return -1;
  const length = Math.max(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < length; i++) {
    const x = a.prerelease[i];
    const y = b.prerelease[i];
    if (x === void 0) return -1;
    if (y === void 0) return 1;
    const nx = /^\d+$/.test(x);
    const ny = /^\d+$/.test(y);
    if (nx && ny) {
      const diff = Number(x) - Number(y);
      if (diff !== 0) return diff > 0 ? 1 : -1;
    } else if (nx !== ny) {
      return nx ? -1 : 1;
    } else if (x !== y) {
      return x > y ? 1 : -1;
    }
  }
  return 0;
}

// src/internal.ts
import { lookup } from "node:dns/promises";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
var PACKAGE_NAME_PATTERN = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;
var PROFILE_NAME_PATTERN = /^[a-zA-Z0-9._-]+$/;
var RemoteError = class extends Error {
  errorCode;
  constructor(errorCode, message) {
    super(message);
    this.errorCode = errorCode;
  }
};
function readPackageName(value) {
  if (typeof value !== "string") return void 0;
  const packageName = value.trim();
  if (!packageName || packageName.length > 214 || !PACKAGE_NAME_PATTERN.test(packageName)) return void 0;
  return packageName;
}
function readTargetVersion(value) {
  if (value === void 0 || value === null || value === "") return void 0;
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return void 0;
  const version = trimmed.replace(/^v/i, "");
  if (!version || /^[v^~]/.test(version)) return null;
  return parseSemver(version) ? version : null;
}
function writeFileAtomicSync(filePath, content) {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = join(
    dir,
    `.${basename(filePath)}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`
  );
  try {
    writeFileSync(tmpPath, content, { encoding: "utf8", mode: 384 });
    renameSync(tmpPath, filePath);
  } catch (error) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
    }
    throw error;
  }
}
function redactSecrets(input) {
  return String(input || "").replace(/\/\/[^/@\s]+:[^/@\s]+@/g, "//***:***@").replace(/(token|password|secret|authorization)=([^&\s]+)/gi, "$1=***");
}
function safeRegistryUrl(url) {
  if (!url) return void 0;
  try {
    const parsed = new URL(url);
    parsed.username = "";
    parsed.password = "";
    return parsed.href;
  } catch {
    return void 0;
  }
}
function assertSafeRemoteUrl(rawUrl, options) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new RemoteError(ERROR_CODES.unsafeRegistry, "\u66F4\u65B0\u6E90 URL \u683C\u5F0F\u4E0D\u5408\u6CD5");
  }
  if (parsed.protocol !== "https:") {
    throw new RemoteError(ERROR_CODES.unsafeRegistry, "\u4EC5\u652F\u6301 HTTPS \u66F4\u65B0\u6E90\u5730\u5740");
  }
  if (parsed.username || parsed.password) {
    throw new RemoteError(ERROR_CODES.unsafeRegistry, "\u66F4\u65B0\u6E90\u5730\u5740\u4E0D\u5141\u8BB8\u5305\u542B\u5185\u5D4C\u8D26\u53F7\u51ED\u636E");
  }
  if (isDisallowedHost(parsed.hostname, options?.blockPrivateNetworks ?? false)) {
    throw new RemoteError(ERROR_CODES.unsafeRegistry, "\u66F4\u65B0\u6E90\u4E3B\u673A\u5730\u5740\u88AB\u5B89\u5168\u7B56\u7565\u62D2\u7EDD");
  }
  return parsed;
}
async function assertResolvedAddressSafe(hostname, options) {
  const bare = String(hostname || "").replace(/^\[|\]$/g, "").trim();
  if (!bare) {
    throw new RemoteError(ERROR_CODES.unsafeRegistry, "\u66F4\u65B0\u6E90\u4E3B\u673A\u5730\u5740\u4E0D\u5408\u6CD5");
  }
  if (isIP(bare) !== 0) {
    if (isDisallowedHost(bare, options?.blockPrivateNetworks ?? false)) {
      throw new RemoteError(ERROR_CODES.unsafeRegistry, "\u66F4\u65B0\u6E90\u4E3B\u673A\u5730\u5740\u88AB\u5B89\u5168\u7B56\u7565\u62D2\u7EDD");
    }
    return;
  }
  let records;
  try {
    records = options?.lookupFn ? await options.lookupFn(bare) : await lookup(bare, { all: true, verbatim: true });
  } catch {
    return;
  }
  for (const record of records) {
    if (record?.address && isDisallowedHost(record.address, options?.blockPrivateNetworks ?? false)) {
      throw new RemoteError(ERROR_CODES.unsafeRegistry, "\u66F4\u65B0\u6E90\u57DF\u540D\u89E3\u6790\u5230\u4E86\u53D7\u9650\u5236\u7684\u672C\u673A\u6216\u5143\u6570\u636E\u5730\u5740");
    }
  }
}
function profileCandidates() {
  const dshHome = process.env.DSH_HOME || join(homedir(), ".dsh");
  const profilesDir = join(dshHome, "profiles");
  const rawPreferred = (process.env.DSH_PROFILE || "").trim();
  if (rawPreferred && PROFILE_NAME_PATTERN.test(rawPreferred)) {
    return [{ dir: join(profilesDir, rawPreferred), profileName: rawPreferred, isolated: true }];
  }
  const names = ["desktop", "default", "web"];
  const candidates = names.map((profileName) => ({ dir: join(profilesDir, profileName), profileName, isolated: false })).filter((candidate) => existsSync(join(candidate.dir, "package.json")));
  if (candidates.length === 0) {
    candidates.push({ dir: join(profilesDir, "desktop"), profileName: "desktop", isolated: false });
  }
  return candidates;
}
function readProfileContextService(ctx) {
  let raw;
  try {
    raw = ctx?.get?.("profileContext");
  } catch {
    return void 0;
  }
  if (!raw || typeof raw !== "object" || typeof raw.dir !== "string" || !raw.dir.trim()) {
    return void 0;
  }
  const rawName = typeof raw.name === "string" ? raw.name.trim() : "";
  const profileName = rawName && PROFILE_NAME_PATTERN.test(rawName) ? rawName : "desktop";
  const pm = raw.packageManager && typeof raw.packageManager.command === "string" && Array.isArray(raw.packageManager.args) ? {
    command: raw.packageManager.command,
    args: raw.packageManager.args.map((arg) => String(arg)),
    env: raw.packageManager.env && typeof raw.packageManager.env === "object" ? Object.fromEntries(
      Object.entries(raw.packageManager.env).filter(
        (entry) => typeof entry[1] === "string"
      )
    ) : {}
  } : void 0;
  return {
    dir: raw.dir,
    profileName,
    packageManager: pm,
    isolated: true
  };
}
function resolveActiveProfiles(ctx) {
  const fromHost = readProfileContextService(ctx);
  if (fromHost) return [fromHost];
  return profileCandidates();
}
function readProfileDependencies(profileDir) {
  const manifestPath = join(profileDir, "package.json");
  if (!existsSync(manifestPath)) return {};
  try {
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    return {
      ...manifest?.optionalDependencies || {},
      ...manifest?.devDependencies || {},
      ...manifest?.dependencies || {}
    };
  } catch {
    return {};
  }
}
function resolveActiveProfile(ctx, packageName) {
  const profiles = resolveActiveProfiles(ctx);
  if (profiles.length === 1 || profiles[0]?.isolated) {
    return profiles[0];
  }
  if (packageName) {
    const owner = profiles.find(
      (candidate) => Object.prototype.hasOwnProperty.call(readProfileDependencies(candidate.dir), packageName)
    );
    if (owner) return owner;
  }
  return profiles.find((candidate) => candidate.profileName === "desktop") ?? profiles[0];
}
function readInstalledVersion(profileDir, packageName) {
  const nodeModulesRoot = resolve(profileDir, "node_modules");
  const pkgDir = resolve(nodeModulesRoot, packageName);
  const rel = relative(nodeModulesRoot, pkgDir);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return void 0;
  const manifestPath = join(pkgDir, "package.json");
  try {
    const pkg = JSON.parse(readFileSync(manifestPath, "utf8"));
    return typeof pkg.version === "string" && pkg.version.trim() ? pkg.version.trim() : void 0;
  } catch {
    return void 0;
  }
}
function isPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 2147483647) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== "ESRCH";
  }
}
function isProfileWriteLocked(profileDir) {
  const lockPath = join(profileDir, "package.json.lock");
  if (existsSync(lockPath)) {
    try {
      const record = readFileSync(lockPath, "utf8");
      const match = record.match(/^(\d+)\r?\n?$/);
      if (!match) return true;
      const pid = Number(match[1]);
      if (pid === process.pid || isPidAlive(pid)) return true;
    } catch (error) {
      if (error?.code !== "ENOENT") return true;
    }
  }
  const runRecordPath = join(profileDir, ".plugin-manager", "run.json");
  if (existsSync(runRecordPath)) {
    try {
      const data = JSON.parse(readFileSync(runRecordPath, "utf8"));
      const pid = Number(data?.pid);
      if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid || isPidAlive(pid)) {
        return true;
      }
    } catch (error) {
      if (error?.code !== "ENOENT") return true;
    }
  }
  return false;
}
function isLockContentionFailure(output, profileDir) {
  if (isProfileWriteLocked(profileDir)) return true;
  return /FILE_LOCK_TIMEOUT|timed out waiting for the writer lock|package operation.*still running|delete it once no earlier package operation/i.test(
    output || ""
  );
}
function bundleGuardError(packageName, bundle, options) {
  if (bundle?.official === true || isOfficialPackageName(packageName)) {
    return {
      error: "\u5B98\u65B9\u63D2\u4EF6\u7531 DSH \u81EA\u5E26\u7684\u66F4\u65B0\u5165\u53E3\u7BA1\u7406\uFF0C\u8BF7\u4F7F\u7528\u63D2\u4EF6\u9875\u53F3\u4E0A\u89D2\u7684\u300C\u66F4\u65B0\u300D\u6309\u94AE",
      errorCode: ERROR_CODES.officialPlugin
    };
  }
  if (bundle?.availability !== void 0 && bundle.availability !== "profile") {
    return { error: "\u8BE5\u63D2\u4EF6\u672A\u5B89\u88C5\u5230\u5F53\u524D profile\uFF0C\u65E0\u6CD5\u66F4\u65B0", errorCode: ERROR_CODES.notInstalled };
  }
  const hostInstalled = bundle?.installed === true;
  if (!options.declaredInProfile && !hostInstalled || !options.diskVersion) {
    return { error: "\u8BE5\u63D2\u4EF6\u672A\u5B89\u88C5\u5230\u5F53\u524D profile\uFF0C\u65E0\u6CD5\u66F4\u65B0", errorCode: ERROR_CODES.notInstalled };
  }
  return void 0;
}
function parseGithubSource(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const hashIndex = trimmed.indexOf("#");
  const rawBase = hashIndex >= 0 ? trimmed.slice(0, hashIndex) : trimmed;
  const rawFragment = hashIndex >= 0 ? trimmed.slice(hashIndex + 1).trim() : "";
  const cleaned = rawBase.trim().replace(/^git\+/, "").replace(/\.git$/i, "").replace(/\/+$/, "");
  if (!cleaned) return null;
  let owner = "";
  let repo = "";
  const match = cleaned.match(
    /(?:github:|^https?:\/\/github\.com\/|^git@github\.com:|^git:\/\/github\.com\/|^ssh:\/\/git@github\.com\/)([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)/i
  );
  if (match) {
    owner = match[1];
    repo = match[2];
  } else if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(cleaned)) {
    [owner, repo] = cleaned.split("/");
  } else {
    return null;
  }
  let ref;
  let subpath;
  if (rawFragment) {
    const parts = rawFragment.split("&").map((s) => s.trim()).filter(Boolean);
    for (const part of parts) {
      if (part.startsWith("path:")) {
        const normalizedPath = part.slice("path:".length).trim().replace(/\\/g, "/").split("/").filter((seg) => seg && seg !== "." && seg !== "..").join("/");
        if (normalizedPath) subpath = normalizedPath;
      } else if (/^[0-9a-f]{40}$/i.test(part)) {
      } else if (!part.includes(":") && !part.includes("..") && /^[A-Za-z0-9._/-]+$/.test(part)) {
        ref = part;
      }
    }
  }
  return {
    owner,
    repo,
    ...ref ? { ref } : {},
    ...subpath ? { subpath } : {}
  };
}
function resolvePackageOrigin(profileDir, packageName, hostBundleSource) {
  const spec = readProfileDependencies(profileDir)[packageName];
  const fromManifest = parseGithubSource(spec);
  if (fromManifest) return { isGithub: true, github: fromManifest, declaredSpec: spec };
  if (!spec && hostBundleSource) {
    const fromHost = parseGithubSource(hostBundleSource);
    if (fromHost) return { isGithub: true, github: fromHost, declaredSpec: hostBundleSource };
  }
  return { isGithub: false, declaredSpec: spec || hostBundleSource };
}
function formatWorkspaceExcludeScalar(entry) {
  if (/^[A-Za-z0-9][A-Za-z0-9@._/| -]*$/.test(entry) && !entry.includes(" #")) {
    return entry;
  }
  return `"${entry.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}
function unquoteWorkspaceExcludeScalar(raw) {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  return trimmed.replace(/\s+#.*$/, "").trim();
}
function matchWorkspaceExcludeEntry(entry, packageName) {
  if (entry === packageName) return { exactAll: true };
  if (entry.startsWith(`${packageName}@`)) {
    const rawVers = entry.slice(packageName.length + 1).trim();
    const versions = rawVers.split(/\s*\|\|\s*/).map((v) => v.trim()).filter(Boolean);
    return { exactAll: false, versions };
  }
  return null;
}
function applyMinimumReleaseAgeExemptionYaml(existingContent, packageName, targetVersion) {
  const eol = existingContent?.includes("\r\n") ? "\r\n" : "\n";
  const nextEntry = `${packageName}@${targetVersion}`;
  const newScalar = formatWorkspaceExcludeScalar(nextEntry);
  if (!existingContent || !existingContent.trim()) {
    return [`packages:`, `  - .`, ``, `minimumReleaseAgeExclude:`, `  - ${newScalar}`, ``].join(eol);
  }
  const lines = existingContent.split(/\r?\n/);
  const keyLineIdx = lines.findIndex((line) => /^minimumReleaseAgeExclude\s*:/.test(line));
  if (keyLineIdx === -1) {
    while (lines.length > 0 && lines[lines.length - 1].trim() === "") {
      lines.pop();
    }
    lines.push("minimumReleaseAgeExclude:", `  - ${newScalar}`, "");
    return lines.join(eol);
  }
  const keyMatch = lines[keyLineIdx].match(/^minimumReleaseAgeExclude\s*:(.*)$/);
  const inlineRaw = (keyMatch?.[1] || "").replace(/\s+#.*$/, "").trim();
  if (inlineRaw.startsWith("[") && inlineRaw.endsWith("]")) {
    const inner = inlineRaw.slice(1, -1).trim();
    const existingItems = inner ? inner.split(",").map((s) => unquoteWorkspaceExcludeScalar(s)).filter(Boolean) : [];
    let matched = false;
    const nextItems = [];
    for (const item of existingItems) {
      const m = matchWorkspaceExcludeEntry(item, packageName);
      if (!m) {
        nextItems.push(item);
        continue;
      }
      matched = true;
      if (m.exactAll || m.versions?.length === 1 && m.versions[0] === targetVersion) {
        return existingContent;
      }
      nextItems.push(nextEntry);
    }
    if (!matched) nextItems.push(nextEntry);
    lines.splice(keyLineIdx, 1, "minimumReleaseAgeExclude:", ...nextItems.map((it) => `  - ${formatWorkspaceExcludeScalar(it)}`));
    return lines.join(eol);
  }
  const listItems = [];
  let blockEndIdx = keyLineIdx;
  for (let i = keyLineIdx + 1; i < lines.length; i++) {
    const line = lines[i];
    if (/^[^\s#-]/.test(line)) break;
    const itemMatch = line.match(/^(\s*)-\s+(.*)$/);
    if (itemMatch) {
      listItems.push({
        index: i,
        indent: itemMatch[1] || "  ",
        entry: unquoteWorkspaceExcludeScalar(itemMatch[2])
      });
      blockEndIdx = i;
    }
  }
  const matchingItems = listItems.filter((item) => matchWorkspaceExcludeEntry(item.entry, packageName) !== null);
  if (matchingItems.length > 0) {
    const first = matchingItems[0];
    const firstMatch = matchWorkspaceExcludeEntry(first.entry, packageName);
    if (matchingItems.length === 1 && (firstMatch.exactAll || firstMatch.versions?.length === 1 && firstMatch.versions[0] === targetVersion)) {
      return existingContent;
    }
    if (matchingItems.some((item) => matchWorkspaceExcludeEntry(item.entry, packageName)?.exactAll)) {
      return existingContent;
    }
    lines[first.index] = `${first.indent}- ${newScalar}`;
    for (let i = matchingItems.length - 1; i >= 1; i--) {
      lines.splice(matchingItems[i].index, 1);
    }
    return lines.join(eol);
  }
  const indent = listItems[0]?.indent || "  ";
  lines.splice(blockEndIdx + 1, 0, `${indent}- ${newScalar}`);
  return lines.join(eol);
}
function captureSnapshot(profileDir) {
  const manifestPath = join(profileDir, "package.json");
  const lockfilePath = join(profileDir, "pnpm-lock.yaml");
  const workspacePath = join(profileDir, "pnpm-workspace.yaml");
  return {
    manifest: existsSync(manifestPath) ? readFileSync(manifestPath, "utf8") : null,
    lockfile: existsSync(lockfilePath) ? readFileSync(lockfilePath, "utf8") : null,
    workspace: existsSync(workspacePath) ? readFileSync(workspacePath, "utf8") : null
  };
}
function restoreSnapshot(profileDir, snapshot) {
  if (isProfileWriteLocked(profileDir)) {
    return false;
  }
  try {
    if (snapshot.manifest !== null) {
      writeFileAtomicSync(join(profileDir, "package.json"), snapshot.manifest);
    }
    const lockfilePath = join(profileDir, "pnpm-lock.yaml");
    if (snapshot.lockfile !== null) {
      writeFileAtomicSync(lockfilePath, snapshot.lockfile);
    } else if (existsSync(lockfilePath)) {
      rmSync(lockfilePath, { force: true });
    }
    const workspacePath = join(profileDir, "pnpm-workspace.yaml");
    if (snapshot.workspace !== null) {
      writeFileAtomicSync(workspacePath, snapshot.workspace);
    } else if (existsSync(workspacePath)) {
      rmSync(workspacePath, { force: true });
    }
    return true;
  } catch {
    return false;
  }
}
async function rollbackAfterFailure(profileDir, packageName, previousVersion, snapshot, forceAlign, alignFn) {
  if (isProfileWriteLocked(profileDir)) return "failed";
  const restored = restoreSnapshot(profileDir, snapshot);
  if (!restored) return "failed";
  const versionAfterRestore = readInstalledVersion(profileDir, packageName);
  const drifted = forceAlign || Boolean(previousVersion) && versionAfterRestore !== previousVersion;
  if (snapshot.lockfile === null) {
    return drifted ? "failed" : "restored";
  }
  if (!drifted) return "restored";
  const alignment = await alignFn(profileDir);
  if (alignment !== "aligned") return "failed";
  if (previousVersion) {
    const finalVersion = readInstalledVersion(profileDir, packageName);
    if (finalVersion !== previousVersion) return "failed";
  }
  return "restored";
}
function shouldFallbackToOfficial(settings, registryTarget) {
  if (!settings.fallbackToOfficial || !registryTarget.valid) return false;
  if (registryTarget.kind === "official") return false;
  if (registryTarget.kind === "mirror") return true;
  const entry = settings.customRegistries.find((item) => normalizeRegistryUrl(item.url) === registryTarget.url);
  return entry?.allowPublicFallback === true;
}

// src/index.ts
var name = PLUGIN_NAME;
var inject = [];
var INSTALL_TIMEOUT_MS = 18e4;
var ROLLBACK_TIMEOUT_MS = 6e4;
var CHECK_TIMEOUT_MS = 12e3;
var PROBE_CACHE_TTL_MS = 5 * 6e4;
var MAX_REDIRECTS = 5;
var MAX_JSON_BYTES = 4 * 1024 * 1024;
var OUTPUT_LIMIT = 8e3;
var ALLOWED_CHILD_ENV_KEYS = [
  "PATH",
  "Path",
  "PATHEXT",
  "SystemRoot",
  "SYSTEMROOT",
  "SystemDrive",
  "WINDIR",
  "windir",
  "COMSPEC",
  "ComSpec",
  "TEMP",
  "TMP",
  "TMPDIR",
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "APPDATA",
  "LOCALAPPDATA",
  "ProgramData",
  "ProgramFiles",
  "ProgramFiles(x86)",
  "CommonProgramFiles",
  "USERNAME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "XDG_CACHE_HOME",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "PNPM_HOME",
  "PNPM_STORE_DIR",
  "NPM_CONFIG_CACHE",
  "npm_config_cache",
  "DSH_HOME",
  "DSH_PROFILE",
  "DSH_DESKTOP_NODE_EXECUTABLE",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  "REQUESTS_CA_BUNDLE",
  "CURL_CA_BUNDLE"
];
var ALLOWED_PM_ENV_KEYS = /* @__PURE__ */ new Set([
  "PATH",
  "Path",
  "ELECTRON_RUN_AS_NODE",
  "DSH_DESKTOP_NODE_EXECUTABLE",
  "PNPM_HOME",
  "PNPM_STORE_DIR"
]);
function live(schema) {
  const s = schema;
  return typeof s?.volatile === "function" ? s.volatile() : schema;
}
function createConfigSchema() {
  try {
    return Schema.object({
      registry: live(
        Schema.string().default("npmjs").description("\u7B2C\u4E09\u65B9\u63D2\u4EF6\u66F4\u65B0\u6E90\uFF1Anpmjs\uFF08npm \u5B98\u65B9\uFF09/ npmmirror\uFF08\u56FD\u5185\u955C\u50CF\uFF09/ \u81EA\u5B9A\u4E49\u6E90 URL\uFF1BUpdate registry: npmjs | npmmirror | custom URL")
      ),
      customRegistries: live(
        Schema.array(
          Schema.object({
            name: Schema.string().default(""),
            url: Schema.string().default(""),
            allowPublicFallback: Schema.boolean().default(false)
          })
        ).default([]).description("\u81EA\u5B9A\u4E49\u66F4\u65B0\u6E90\u5217\u8868 / Custom update registries")
      ),
      fallbackToOfficial: live(
        Schema.boolean().default(true).description("\u975E\u5B98\u65B9\u6E90\u5B89\u88C5\u5931\u8D25\u65F6\uFF0C\u81EA\u52A8\u6539\u7528 npm \u5B98\u65B9\u6E90\u91CD\u8BD5\u4E00\u6B21 / Retry once on npm official after a non-official registry fails")
      ),
      alwaysShowDetailButton: live(
        Schema.boolean().default(false).description("\u59CB\u7EC8\u5728\u63D2\u4EF6\u8BE6\u60C5\u9875\u663E\u793A\u300C\u6781\u901F\u66F4\u65B0\u300D\u6309\u94AE / Always show the Fast Update button on plugin detail pages")
      )
    });
  } catch {
    return void 0;
  }
}
var Config = createConfigSchema();
function readField(field, fallback) {
  let raw = field;
  if (field && typeof field === "object" && typeof field.get === "function") {
    try {
      raw = field.get();
    } catch {
      raw = void 0;
    }
  }
  return raw === void 0 || raw === null ? fallback : raw;
}
function readSettings(config) {
  const registryRaw = readField(config?.registry, "npmjs");
  const customRaw = readField(config?.customRegistries, []);
  const customRegistries = Array.isArray(customRaw) ? customRaw.map((item) => ({
    name: typeof item?.name === "string" ? item.name.trim() : "",
    url: normalizeRegistryUrl(typeof item?.url === "string" ? item.url : "") ?? "",
    ...item?.allowPublicFallback === true ? { allowPublicFallback: true } : {}
  })).filter((item) => !!item.url) : [];
  return {
    registry: typeof registryRaw === "string" && registryRaw.trim() ? registryRaw.trim() : "npmjs",
    customRegistries,
    fallbackToOfficial: readField(config?.fallbackToOfficial, true),
    alwaysShowDetailButton: readField(config?.alwaysShowDetailButton, false)
  };
}
function resolveConfiguredTarget(settings) {
  const target = resolveConfiguredRegistry(settings.registry);
  if (!target.valid) {
    throw new RemoteError(
      ERROR_CODES.unsafeRegistry,
      "\u66F4\u65B0\u6E90 URL \u4E0D\u7B26\u5408\u5B89\u5168\u7B56\u7565\uFF08\u4EC5\u652F\u6301\u65E0\u51ED\u636E HTTPS \u4E14\u7981\u6B62\u672C\u673A/\u5143\u6570\u636E\u5730\u5740\uFF09"
    );
  }
  return target;
}
function logWarning(ctx, message) {
  const safe = redactSecrets(message);
  try {
    const logger = typeof ctx?.logger === "function" ? ctx.logger(PLUGIN_NAME) : ctx?.logger;
    if (typeof logger?.warn === "function") {
      logger.warn(safe);
      return;
    }
  } catch {
  }
  try {
    console.warn(`[${PLUGIN_NAME}] ${safe}`);
  } catch {
  }
}
function getService(ctx, names) {
  for (const service of names) {
    try {
      const direct = ctx?.get?.(service);
      if (direct !== void 0) return direct;
    } catch {
    }
  }
  return void 0;
}
async function readAllBundles(ctx) {
  for (const service of ["pluginManager", "plugin-manager"]) {
    try {
      const manager = ctx?.get?.(service);
      if (typeof manager?.listBundles !== "function") continue;
      const bundles = await manager.listBundles();
      if (Array.isArray(bundles)) return bundles;
    } catch {
    }
  }
  return [];
}
async function readBundleInfo(ctx, packageName) {
  const bundles = await readAllBundles(ctx);
  return bundles.find((item) => item && item.name === packageName);
}
async function listInstalledThirdPartyPackages(ctx) {
  const bundles = await readAllBundles(ctx);
  const bundleMap = /* @__PURE__ */ new Map();
  for (const b of bundles) {
    if (b && typeof b.name === "string") bundleMap.set(b.name, b);
  }
  const profiles = resolveActiveProfiles(ctx).map((candidate) => ({
    ...candidate,
    deps: readProfileDependencies(candidate.dir)
  }));
  const isolatedSingleProfile = profiles.length === 1 && profiles[0].isolated;
  const primaryProfile = profiles.find((p) => p.profileName === "desktop") ?? profiles[0];
  const manifestDepsByPackage = /* @__PURE__ */ new Map();
  for (const candidate of profiles) {
    for (const [depName, spec] of Object.entries(candidate.deps)) {
      if (!manifestDepsByPackage.has(depName) && typeof spec === "string") {
        manifestDepsByPackage.set(depName, spec);
      }
    }
  }
  const candidateNames = isolatedSingleProfile ? /* @__PURE__ */ new Set([...manifestDepsByPackage.keys()]) : /* @__PURE__ */ new Set([...manifestDepsByPackage.keys(), ...bundleMap.keys()]);
  const result = [];
  for (const rawName of candidateNames) {
    const packageName = readPackageName(rawName);
    if (!packageName || isOfficialPackageName(packageName)) continue;
    const bundle = bundleMap.get(packageName);
    if (bundle?.official === true) continue;
    if (bundle?.availability !== void 0 && bundle.availability !== "profile") continue;
    const declaredSpec = manifestDepsByPackage.get(packageName);
    if (!declaredSpec && bundle?.installed !== true) continue;
    const owner = profiles.find((p) => Object.prototype.hasOwnProperty.call(p.deps, packageName)) ?? primaryProfile;
    const currentVersion = readInstalledVersion(owner.dir, packageName);
    if (!currentVersion) continue;
    result.push({
      packageName,
      dir: owner.dir,
      currentVersion,
      source: declaredSpec || bundle?.source
    });
  }
  return result;
}
function encodePackageName(packageName) {
  return encodeURIComponent(packageName).replace(/^%40/i, "@");
}
async function readResponseJsonBounded(response) {
  const rawLength = response.headers.get("content-length");
  if (rawLength !== null) {
    const declaredLength = Number(rawLength);
    if (Number.isFinite(declaredLength) && declaredLength > MAX_JSON_BYTES) {
      try {
        await response.body?.cancel?.();
      } catch {
      }
      throw new RemoteError(ERROR_CODES.offline, "\u66F4\u65B0\u6E90\u54CD\u5E94\u4F53\u4F53\u79EF\u8D85\u51FA\u9650\u5236");
    }
  }
  const body = response.body;
  if (body && typeof body.getReader === "function") {
    const reader = body.getReader();
    const chunks = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        totalBytes += value.byteLength;
        if (totalBytes > MAX_JSON_BYTES) {
          try {
            await reader.cancel();
          } catch {
          }
          throw new RemoteError(ERROR_CODES.offline, "\u66F4\u65B0\u6E90\u54CD\u5E94\u4F53\u4F53\u79EF\u8D85\u51FA\u9650\u5236");
        }
        chunks.push(value);
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {
      }
    }
    const merged = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const text = new TextDecoder("utf-8").decode(merged);
    return JSON.parse(text);
  }
  const buf = await response.arrayBuffer();
  if (buf.byteLength > MAX_JSON_BYTES) {
    throw new RemoteError(ERROR_CODES.offline, "\u66F4\u65B0\u6E90\u54CD\u5E94\u4F53\u4F53\u79EF\u8D85\u51FA\u9650\u5236");
  }
  return JSON.parse(new TextDecoder("utf-8").decode(buf));
}
async function fetchJson(url, timeoutMs = CHECK_TIMEOUT_MS, externalSignal, accept = "application/json", options) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const signal = externalSignal ? AbortSignal.any([controller.signal, externalSignal]) : controller.signal;
  try {
    let currentUrl = url;
    const initialHost = (() => {
      try {
        return new URL(url).hostname;
      } catch {
        return "";
      }
    })();
    const startedPublic = !isDisallowedHost(initialHost, true);
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const enforcePrivateBlock = Boolean(options?.blockPrivateNetworks) || hop > 0 && startedPublic;
      const parsed = assertSafeRemoteUrl(currentUrl, { blockPrivateNetworks: enforcePrivateBlock });
      await assertResolvedAddressSafe(parsed.hostname, { blockPrivateNetworks: enforcePrivateBlock });
      const response = await fetch(parsed.href, {
        headers: {
          accept,
          "user-agent": PLUGIN_NAME
        },
        signal,
        redirect: "manual"
      });
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        try {
          await response.body?.cancel?.();
        } catch {
        }
        if (!location || hop === MAX_REDIRECTS) {
          throw new RemoteError(ERROR_CODES.offline, `HTTP ${response.status} \u91CD\u5B9A\u5411\u6B21\u6570\u8FC7\u591A\u6216\u7F3A\u5C11\u76EE\u6807`);
        }
        currentUrl = new URL(location, parsed.href).href;
        continue;
      }
      if (!response.ok) {
        try {
          await response.body?.cancel?.();
        } catch {
        }
        throw new RemoteError(ERROR_CODES.offline, `HTTP ${response.status}`);
      }
      return await readResponseJsonBounded(response);
    }
    throw new RemoteError(ERROR_CODES.offline, "\u91CD\u5B9A\u5411\u6B21\u6570\u8FC7\u591A");
  } catch (error) {
    if (error instanceof RemoteError) throw error;
    if (controller.signal.aborted) throw new RemoteError(ERROR_CODES.timeout, "\u68C0\u67E5\u66F4\u65B0\u8D85\u65F6");
    if (externalSignal?.aborted || error?.name === "AbortError") throw error;
    throw new RemoteError(ERROR_CODES.offline, redactSecrets(error?.message || "\u7F51\u7EDC\u8BF7\u6C42\u5931\u8D25"));
  } finally {
    clearTimeout(timer);
  }
}
function parseStrictRemoteVersion(raw, invalidMsg) {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new RemoteError(ERROR_CODES.offline, invalidMsg);
  }
  const clean = raw.trim().replace(/^v/i, "");
  if (!parseSemver(clean)) {
    throw new RemoteError(ERROR_CODES.invalidTargetVersion, `\u8FDC\u7AEF\u8FD4\u56DE\u4E86\u975E\u6CD5\u7248\u672C\u53F7: ${redactSecrets(raw.trim())}`);
  }
  return clean;
}
async function fetchNpmLatest(packageName, registry) {
  const data = await fetchJson(
    `${registry}${encodePackageName(packageName)}`,
    CHECK_TIMEOUT_MS,
    void 0,
    "application/vnd.npm.install-v1+json, application/json;q=0.9"
  );
  const version = parseStrictRemoteVersion(data?.["dist-tags"]?.latest, "\u66F4\u65B0\u6E90\u672A\u8FD4\u56DE\u6700\u65B0\u7248\u672C\u53F7");
  return {
    version,
    registry,
    isGithub: false
  };
}
function encodeRefSegments(value) {
  return value.split("/").map((seg) => encodeURIComponent(seg)).join("/");
}
async function fetchGithubPackageJson(github) {
  const { owner, repo, ref, subpath } = github;
  const targetRef = encodeRefSegments(ref || "HEAD");
  const pkgPath = subpath ? `${encodeRefSegments(subpath)}/package.json` : "package.json";
  const urls = [
    `https://cdn.jsdelivr.net/gh/${owner}/${repo}@${targetRef}/${pkgPath}`,
    `https://raw.githubusercontent.com/${owner}/${repo}/${targetRef}/${pkgPath}`
  ];
  const controller = new AbortController();
  const attempts = urls.map(async (url) => {
    const data = await fetchJson(url, CHECK_TIMEOUT_MS, controller.signal, "application/json", {
      blockPrivateNetworks: true
    });
    const version = parseStrictRemoteVersion(data?.version, "GitHub \u4ED3\u5E93 package.json \u7F3A\u5C11\u7248\u672C\u53F7");
    return {
      version,
      isGithub: true
    };
  });
  try {
    return await Promise.any(attempts);
  } catch (error) {
    const errors = Array.isArray(error?.errors) ? error.errors : [];
    const remote = errors.find((e) => e instanceof RemoteError && e.errorCode !== ERROR_CODES.timeout) ?? errors.find((e) => e instanceof RemoteError);
    throw remote ?? new RemoteError(ERROR_CODES.offline, "\u65E0\u6CD5\u8BFB\u53D6 GitHub \u4ED3\u5E93\u7248\u672C\u4FE1\u606F");
  } finally {
    controller.abort();
  }
}
async function resolveRemotePackage(packageName, profileDir, registryTarget, hostBundleSource) {
  const origin = resolvePackageOrigin(profileDir, packageName, hostBundleSource);
  if (origin.isGithub && origin.github) {
    const info2 = await fetchGithubPackageJson(origin.github);
    return { info: info2, origin, registry: registryTarget.url };
  }
  const info = await fetchNpmLatest(packageName, registryTarget.url);
  return { info, origin, registry: registryTarget.url };
}
function desktopCliCandidates() {
  const candidates = [];
  const override = process.env.DSH_CLI_JS?.trim();
  if (override) candidates.push(override);
  const appRel = join2("app.asar", "dsh", "node_modules", "@deepseek-ai", "dsh-desktop-host", "lib", "cli.js");
  const cliRel = join2("resources", appRel);
  const execDir = process.execPath ? dirname2(process.execPath) : "";
  if (execDir) {
    candidates.push(join2(execDir, cliRel));
    candidates.push(join2(execDir, "..", "Resources", appRel));
  }
  if (process.env.LOCALAPPDATA) candidates.push(join2(process.env.LOCALAPPDATA, "Programs", "DeepSeek Harness", cliRel));
  return candidates;
}
function pnpmCandidates() {
  const candidates = [];
  const override = process.env.DSH_PNPM_JS?.trim();
  if (override) candidates.push(override);
  const runtimeRel = join2("runtime", "primary-runtime", "dependencies", "pnpm", "bin", "pnpm.mjs");
  const rel = join2("resources", runtimeRel);
  const execDir = process.execPath ? dirname2(process.execPath) : "";
  if (execDir) {
    candidates.push(join2(execDir, rel));
    candidates.push(join2(execDir, "..", "Resources", runtimeRel));
    candidates.push(join2(execDir, "..", rel));
  }
  const dshHome = process.env.DSH_HOME?.trim() || join2(homedir2(), ".dsh");
  candidates.push(join2(dshHome, "dsh-runtimes", "dsh-primary-runtime", "dependencies", "pnpm", "bin", "pnpm.mjs"));
  if (process.env.LOCALAPPDATA) candidates.push(join2(process.env.LOCALAPPDATA, "Programs", "DeepSeek Harness", rel));
  return candidates;
}
function isStandardNamedProfileDir(profile) {
  const dshHome = process.env.DSH_HOME || join2(homedir2(), ".dsh");
  return resolve2(profile.dir) === resolve2(join2(dshHome, "profiles", profile.profileName));
}
function createChildEnv(registry, pmEnv) {
  const env = {
    ELECTRON_RUN_AS_NODE: "1",
    GIT_TERMINAL_PROMPT: "0",
    DSH_DESKTOP_NODE_EXECUTABLE: process.env.DSH_DESKTOP_NODE_EXECUTABLE || process.execPath,
    npm_config_update_notifier: "false",
    pnpm_config_update_notifier: "false",
    npm_config_fund: "false",
    npm_config_audit: "false"
  };
  for (const key of ALLOWED_CHILD_ENV_KEYS) {
    const val = process.env[key];
    if (typeof val === "string") env[key] = val;
  }
  if (pmEnv) {
    for (const [k, v] of Object.entries(pmEnv)) {
      if (ALLOWED_PM_ENV_KEYS.has(k) && typeof v === "string") {
        env[k] = v;
      }
    }
  }
  if (registry) env.npm_config_registry = registry;
  return env;
}
function writeTargetedReleaseAgeExemption(profileDir, packageName, targetVersion) {
  if (isProfileWriteLocked(profileDir)) {
    throw new RemoteError(ERROR_CODES.installInProgress, "profile \u6B63\u88AB\u5176\u4ED6\u64CD\u4F5C\u9501\u5B9A\uFF0C\u8DF3\u8FC7\u5199\u5165\u8C41\u514D\u914D\u7F6E");
  }
  const workspacePath = join2(profileDir, "pnpm-workspace.yaml");
  const existing = existsSync2(workspacePath) ? readFileSync2(workspacePath, "utf8") : null;
  const next = applyMinimumReleaseAgeExemptionYaml(existing, packageName, targetVersion);
  if (next !== existing) {
    writeFileAtomicSync(workspacePath, next);
  }
}
function buildInstallCommand(profile, spec, registry) {
  if (!PROFILE_NAME_PATTERN.test(profile.profileName)) {
    return { error: "profile \u540D\u79F0\u4E0D\u5408\u6CD5" };
  }
  if (!spec || spec.startsWith("-") || /\s/.test(spec)) {
    return { error: "\u5B89\u88C5\u89C4\u683C\u4E0D\u5408\u6CD5" };
  }
  const env = createChildEnv(registry, profile.packageManager?.env);
  const extraArgs = ["--config.update-notifier=false"];
  const cliJs = desktopCliCandidates().find((candidate) => existsSync2(candidate));
  if (cliJs && isStandardNamedProfileDir(profile)) {
    return {
      command: process.execPath,
      args: ["--expose-internals", cliJs, "plugin", "--profile", profile.profileName, "add", spec, `--registry=${registry}`, ...extraArgs],
      env
    };
  }
  if (profile.packageManager?.command) {
    return {
      command: profile.packageManager.command,
      args: [...profile.packageManager.args, "add", spec, "--ignore-scripts", `--registry=${registry}`, ...extraArgs],
      env
    };
  }
  const pnpmJs = pnpmCandidates().find((candidate) => existsSync2(candidate));
  if (pnpmJs) {
    return {
      command: process.execPath,
      args: ["--expose-internals", pnpmJs, "add", spec, "--ignore-scripts", `--registry=${registry}`, ...extraArgs],
      env
    };
  }
  return {
    command: "pnpm",
    args: ["add", spec, "--ignore-scripts", `--registry=${registry}`, ...extraArgs],
    env
  };
}
function killChildTree(child) {
  if (!child || child.exitCode !== null) return;
  if (process.platform === "win32" && child.pid) {
    try {
      const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
        shell: false,
        windowsHide: true,
        stdio: "ignore"
      });
      killer.on("error", () => {
      });
      killer.unref?.();
    } catch {
    }
  }
  try {
    child.kill();
  } catch {
  }
  try {
    child.kill("SIGKILL");
  } catch {
  }
}
function spawnCommand(command, args, cwd, env, timeoutMs) {
  return new Promise((resolvePromise) => {
    let output = "";
    let settled = false;
    let timedOut = false;
    let timer;
    let forceTimer;
    const append = (chunk) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString();
      output = output.length + text.length > OUTPUT_LIMIT ? (output + text).slice(-OUTPUT_LIMIT) : output + text;
    };
    const finish = (ok, error) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (forceTimer) clearTimeout(forceTimer);
      resolvePromise({ ok, output, error, timedOut });
    };
    let child;
    try {
      child = spawn(command, args, {
        cwd,
        shell: false,
        windowsHide: true,
        env
      });
    } catch (error) {
      finish(false, redactSecrets(error?.message || "\u65E0\u6CD5\u542F\u52A8\u8FDB\u7A0B"));
      return;
    }
    child.stdout?.on("data", append);
    child.stderr?.on("data", append);
    child.on("error", (error) => finish(false, redactSecrets(error?.message || "\u8FDB\u7A0B\u6267\u884C\u9519\u8BEF")));
    child.on("close", (code) => {
      if (timedOut) return finish(false, `\u547D\u4EE4\u8D85\u65F6\uFF08${Math.round(timeoutMs / 1e3)} \u79D2\uFF09`);
      if (code === 0) return finish(true);
      finish(false, redactSecrets(`\u8FDB\u7A0B\u9000\u51FA\u7801 ${code ?? "unknown"}`));
    });
    timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      killChildTree(child);
      forceTimer = setTimeout(() => finish(false, `\u547D\u4EE4\u8D85\u65F6\uFF08${Math.round(timeoutMs / 1e3)} \u79D2\uFF09`), 1e4);
      forceTimer.unref?.();
    }, timeoutMs);
    timer.unref?.();
  });
}
function spawnInstall(profile, spec, registry) {
  const plan = buildInstallCommand(profile, spec, registry);
  if ("error" in plan) return Promise.resolve({ ok: false, output: "", error: plan.error, timedOut: false });
  return spawnCommand(plan.command, plan.args, profile.dir, plan.env, INSTALL_TIMEOUT_MS);
}
function isSupplyChainPolicyFailure(output) {
  return /ERR_PNPM_NO_MATURE_MATCHING_VERSION|ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION|minimumReleaseAge/i.test(
    output || ""
  );
}
async function installWithPolicyFallback(profile, packageName, targetVersion, isGithub, spec, registry) {
  const attempt = await spawnInstall(profile, spec, registry);
  if (!attempt.ok && !attempt.timedOut && !isGithub && !isLockContentionFailure(attempt.output, profile.dir) && isSupplyChainPolicyFailure(attempt.output)) {
    try {
      writeTargetedReleaseAgeExemption(profile.dir, packageName, targetVersion);
    } catch (error) {
      return {
        ok: false,
        output: attempt.output,
        error: redactSecrets(error?.message || "\u5199\u5165\u8C41\u514D\u914D\u7F6E\u5931\u8D25"),
        timedOut: false
      };
    }
    return spawnInstall(profile, spec, registry);
  }
  return attempt;
}
async function alignNodeModulesAfterRollback(profile) {
  const env = createChildEnv(void 0, profile.packageManager?.env);
  const args = ["install", "--frozen-lockfile", "--prefer-offline", "--ignore-scripts", "--config.update-notifier=false"];
  if (profile.packageManager?.command) {
    const result2 = await spawnCommand(
      profile.packageManager.command,
      [...profile.packageManager.args, ...args],
      profile.dir,
      env,
      ROLLBACK_TIMEOUT_MS
    );
    return result2.ok ? "aligned" : "failed";
  }
  const pnpmJs = pnpmCandidates().find((candidate) => existsSync2(candidate));
  if (!pnpmJs) return "skipped";
  const result = await spawnCommand(
    process.execPath,
    ["--expose-internals", pnpmJs, ...args],
    profile.dir,
    env,
    ROLLBACK_TIMEOUT_MS
  );
  return result.ok ? "aligned" : "failed";
}
async function performUpdate(ctx, config, profile, params, refresh, onSuccessInvalidate, onReleaseDeferredLock) {
  const { packageName } = params;
  const { dir: profileDir } = profile;
  const settings = readSettings(config);
  const registryTarget = resolveConfiguredTarget(settings);
  const origin = resolvePackageOrigin(profileDir, packageName, params.hostBundleSource);
  const currentVersion = readInstalledVersion(profileDir, packageName);
  if (!currentVersion) {
    return {
      result: { ok: false, packageName, error: "\u8BE5\u63D2\u4EF6\u672A\u5B89\u88C5\u5230\u5F53\u524D profile\uFF0C\u65E0\u6CD5\u66F4\u65B0", errorCode: ERROR_CODES.notInstalled }
    };
  }
  let registryUsed = registryTarget.url;
  let targetVersion = params.targetVersion;
  let spec = "";
  if (origin.isGithub && origin.github) {
    if (!targetVersion) {
      const remote = await fetchGithubPackageJson(origin.github);
      targetVersion = remote.version;
    }
    const fragmentParts = [];
    if (origin.github.ref) fragmentParts.push(origin.github.ref);
    if (origin.github.subpath) fragmentParts.push(`path:${origin.github.subpath}`);
    const fragment = fragmentParts.length > 0 ? `#${fragmentParts.join("&")}` : "";
    spec = `github:${origin.github.owner}/${origin.github.repo}${fragment}`;
  } else {
    const remote = targetVersion ? void 0 : await fetchNpmLatest(packageName, registryUsed);
    targetVersion = targetVersion || remote.version;
    spec = `${packageName}@${targetVersion}`;
  }
  if (!targetVersion || !parseSemver(targetVersion)) {
    return {
      result: { ok: false, packageName, error: "\u65E0\u6CD5\u786E\u5B9A\u5408\u6CD5\u7684\u76EE\u6807\u7248\u672C", errorCode: ERROR_CODES.invalidTargetVersion }
    };
  }
  if (isProfileWriteLocked(profileDir)) {
    return {
      result: {
        ok: false,
        packageName,
        error: "\u539F\u751F\u63D2\u4EF6\u7BA1\u7406\u5668\u6216\u5176\u4ED6\u64CD\u4F5C\u6B63\u5728\u4FEE\u6539\u5F53\u524D profile\uFF0C\u8BF7\u7A0D\u540E\u518D\u8BD5",
        errorCode: ERROR_CODES.installInProgress
      }
    };
  }
  const snapshot = captureSnapshot(profileDir);
  let attempt = await installWithPolicyFallback(profile, packageName, targetVersion, origin.isGithub, spec, registryUsed);
  if (!attempt.ok && !attempt.timedOut && !isLockContentionFailure(attempt.output, profileDir) && !isSupplyChainPolicyFailure(attempt.output) && shouldFallbackToOfficial(settings, registryTarget)) {
    registryUsed = OFFICIAL_REGISTRY;
    attempt = await installWithPolicyFallback(profile, packageName, targetVersion, origin.isGithub, spec, registryUsed);
  }
  if (!attempt.ok) {
    if (isLockContentionFailure(attempt.output, profileDir)) {
      logWarning(ctx, `Update skipped due to lock contention for ${packageName}`);
      return {
        result: {
          ok: false,
          packageName,
          targetVersion,
          source: origin.declaredSpec,
          error: "\u53E6\u4E00\u4E2A\u5B89\u88C5\u6216\u5378\u8F7D\u64CD\u4F5C\u6B63\u5728\u5360\u7528\u914D\u7F6E\u9501\uFF0C\u8BF7\u7A0D\u540E\u518D\u8BD5",
          errorCode: ERROR_CODES.installInProgress
        }
      };
    }
    const rollback = await rollbackAfterFailure(
      profileDir,
      packageName,
      currentVersion,
      snapshot,
      false,
      () => alignNodeModulesAfterRollback(profile)
    );
    logWarning(ctx, `Install failed for ${packageName}@${targetVersion}: ${attempt.error || "unknown"} (rollback=${rollback})`);
    return {
      result: {
        ok: false,
        packageName,
        targetVersion,
        source: origin.declaredSpec,
        rollback,
        error: attempt.timedOut ? "\u66F4\u65B0\u8D85\u65F6\uFF0C\u5DF2\u4E2D\u6B62\u5B89\u88C5" : attempt.error || "\u5B89\u88C5\u5931\u8D25",
        errorCode: attempt.timedOut ? ERROR_CODES.timeout : ERROR_CODES.installFailed
      }
    };
  }
  const installedVersion = readInstalledVersion(profileDir, packageName);
  const verified = installedVersion !== void 0 && parseSemver(installedVersion) !== null && compareSemver(installedVersion, targetVersion) >= 0;
  if (!verified) {
    if (isLockContentionFailure("", profileDir)) {
      logWarning(ctx, `Verification failed under lock contention for ${packageName}`);
      return {
        result: {
          ok: false,
          packageName,
          targetVersion,
          source: origin.declaredSpec,
          rollback: "failed",
          error: `\u5B89\u88C5\u540E\u6821\u9A8C\u672A\u901A\u8FC7\uFF1A\u671F\u671B ${targetVersion}\uFF0C\u5B9E\u9645 ${installedVersion || "\u672A\u77E5"}`,
          errorCode: ERROR_CODES.verificationFailed
        }
      };
    }
    const rollback = await rollbackAfterFailure(
      profileDir,
      packageName,
      currentVersion,
      snapshot,
      true,
      () => alignNodeModulesAfterRollback(profile)
    );
    logWarning(
      ctx,
      `Verification failed for ${packageName}: expected ${targetVersion}, got ${installedVersion || "unknown"} (rollback=${rollback})`
    );
    return {
      result: {
        ok: false,
        packageName,
        targetVersion,
        source: origin.declaredSpec,
        rollback,
        error: `\u5B89\u88C5\u540E\u6821\u9A8C\u672A\u901A\u8FC7\uFF1A\u671F\u671B ${targetVersion}\uFF0C\u5B9E\u9645 ${installedVersion || "\u672A\u77E5"}`,
        errorCode: ERROR_CODES.verificationFailed
      }
    };
  }
  onSuccessInvalidate();
  const selfUpdate = packageName === PLUGIN_NAME;
  if (selfUpdate) {
    const timer = setTimeout(() => {
      void (async () => {
        try {
          await refresh();
        } catch {
        } finally {
          onReleaseDeferredLock();
        }
      })();
    }, 1500);
    timer.unref?.();
    return {
      deferLockRelease: true,
      result: {
        ok: true,
        packageName,
        targetVersion: installedVersion,
        source: origin.declaredSpec,
        rollback: "not-needed"
      }
    };
  }
  try {
    await refresh();
  } catch {
  }
  return {
    result: {
      ok: true,
      packageName,
      targetVersion: installedVersion,
      source: origin.declaredSpec,
      rollback: "not-needed"
    }
  };
}
function jsonResponse(data, status = 200) {
  return Response.json(data, { status, headers: { "cache-control": "no-store" } });
}
function errorResponse(payload, errorCode, error, status = 200) {
  return jsonResponse({ ...payload, ok: false, error, errorCode }, status);
}
function verifyUpdaterRequest(req) {
  const headerVal = req.headers.get(UPDATER_REQUEST_HEADER);
  const contentType = (req.headers.get("content-type") || "").toLowerCase();
  if (headerVal !== "1" || !contentType.includes("application/json")) {
    return errorResponse({}, ERROR_CODES.forbidden, "\u8BF7\u6C42\u5B89\u5168\u6821\u9A8C\u672A\u901A\u8FC7", 403);
  }
  return null;
}
async function parseJsonBody(req) {
  try {
    const body = await req.json();
    return body && typeof body === "object" ? body : {};
  } catch {
    return {};
  }
}
function apply(ctx, config) {
  let disposed = false;
  ctx.effect?.(() => () => {
    disposed = true;
  }, "dsh-plugins-update: lifecycle cleanup");
  const refreshAfterInstall = async () => {
    let reconciled = false;
    try {
      const hmr = getService(ctx, ["hmr"]);
      if (hmr?.runExclusive && typeof hmr.reconcileProfile === "function") {
        await hmr.runExclusive(() => hmr.reconcileProfile([]));
        reconciled = true;
      }
    } catch {
    }
    if (!reconciled) {
      try {
        const packages = getService(ctx, ["pluginPackages"]);
        if (packages?.refresh) await packages.refresh();
      } catch {
      }
    }
    try {
      ctx.emit?.("plugin-manager/changed", { reason: "install" });
    } catch {
    }
  };
  const runningProfiles = /* @__PURE__ */ new Set();
  let cacheEpoch = 0;
  const probeCache = /* @__PURE__ */ new Map();
  const inFlightByKey = /* @__PURE__ */ new Map();
  const invalidateAllCaches = () => {
    cacheEpoch += 1;
    probeCache.clear();
    inFlightByKey.clear();
  };
  const invalidateProfileCaches = (profileDir) => {
    cacheEpoch += 1;
    for (const key of probeCache.keys()) {
      if (key.startsWith(`${profileDir}\0`)) probeCache.delete(key);
    }
    for (const key of inFlightByKey.keys()) {
      if (key.startsWith(`${profileDir}\0`)) inFlightByKey.delete(key);
    }
  };
  ctx.on?.("plugin-manager/changed", invalidateAllCaches);
  let routesRegistered = false;
  const registerRoutes = (conn, scopeCtx = ctx) => {
    if (routesRegistered || disposed) return;
    const registerFetch = conn?.fetch?.register?.bind(conn.fetch);
    if (typeof registerFetch !== "function") return;
    routesRegistered = true;
    scopeCtx.effect?.(() => () => {
      routesRegistered = false;
    }, "dsh-plugins-update: routes registration state");
    scopeCtx.effect(
      () => registerFetch({
        path: CHECK_PATH,
        methods: ["POST"],
        requestBody: "buffered",
        fetch: async (req) => {
          const rejected = verifyUpdaterRequest(req);
          if (rejected) return rejected;
          let packageName = "";
          try {
            const body = await parseJsonBody(req);
            packageName = readPackageName(body?.packageName) ?? "";
            if (!packageName) {
              return errorResponse(
                { packageName: "", hasUpdate: false },
                ERROR_CODES.invalidPackageName,
                "packageName \u5FC5\u987B\u662F\u5408\u6CD5\u7684 npm \u5305\u540D",
                400
              );
            }
            const profile = resolveActiveProfile(ctx, packageName);
            if (!existsSync2(join2(profile.dir, "package.json"))) {
              return errorResponse({ packageName, hasUpdate: false }, ERROR_CODES.profileNotFound, "\u627E\u4E0D\u5230\u53EF\u7528\u7684 DSH profile \u76EE\u5F55");
            }
            const bundle = await readBundleInfo(ctx, packageName);
            const deps = readProfileDependencies(profile.dir);
            const declaredInProfile = Object.prototype.hasOwnProperty.call(deps, packageName);
            const diskVersion = readInstalledVersion(profile.dir, packageName);
            const blocked = bundleGuardError(packageName, bundle, { declaredInProfile, diskVersion });
            if (blocked) return errorResponse({ packageName, hasUpdate: false }, blocked.errorCode, blocked.error);
            const currentVersion = diskVersion;
            const settings = readSettings(config);
            const registryTarget = resolveConfiguredTarget(settings);
            const { info, origin, registry } = await resolveRemotePackage(
              packageName,
              profile.dir,
              registryTarget,
              declaredInProfile ? deps[packageName] : bundle?.source
            );
            const result = {
              ok: true,
              packageName,
              currentVersion,
              latestVersion: info.version,
              hasUpdate: compareSemver(info.version, currentVersion) > 0,
              source: origin.declaredSpec || bundle?.source,
              isGithub: info.isGithub,
              registry: safeRegistryUrl(registry),
              alwaysShowDetailButton: settings.alwaysShowDetailButton
            };
            return jsonResponse(result);
          } catch (error) {
            const errorCode = error instanceof RemoteError ? error.errorCode : ERROR_CODES.unknown;
            logWarning(ctx, `Check failed for ${packageName || "unknown"}: ${error?.message || "unknown"}`);
            return errorResponse(
              { packageName, hasUpdate: false },
              errorCode,
              redactSecrets(error?.message || "\u68C0\u67E5\u66F4\u65B0\u5931\u8D25")
            );
          }
        }
      }),
      "dsh-plugins-update: check route"
    );
    scopeCtx.effect(
      () => registerFetch({
        path: CHECK_ALL_PATH,
        methods: ["POST"],
        requestBody: "buffered",
        fetch: async (req) => {
          const rejected = verifyUpdaterRequest(req);
          if (rejected) return rejected;
          try {
            const body = await parseJsonBody(req);
            const mode = body?.mode === "force" || body?.force === true ? "force" : body?.mode === "reconcile" || body?.reconcile === true ? "reconcile" : "startup";
            const rawKnown = body?.knownUpdates && typeof body.knownUpdates === "object" ? body.knownUpdates : {};
            const clientRegistry = normalizeRegistryUrl(
              typeof body?.clientRegistry === "string" ? body.clientRegistry : void 0
            );
            const settings = readSettings(config);
            const registryTarget = resolveConfiguredTarget(settings);
            const activeProfile = resolveActiveProfile(ctx);
            const cacheKey = `${activeProfile.dir}\0${registryTarget.url}`;
            const flightKey = `${cacheKey}\0${mode}`;
            const runBatch = async () => {
              const batchEpoch = cacheEpoch;
              const installed = await listInstalledThirdPartyPackages(ctx);
              const now = Date.now();
              let profileProbeMap = probeCache.get(cacheKey);
              if (!profileProbeMap) {
                profileProbeMap = /* @__PURE__ */ new Map();
                probeCache.set(cacheKey, profileProbeMap);
              }
              const clientRegistryMatches = !clientRegistry || clientRegistry === registryTarget.url;
              const updatable2 = {};
              const githubPackages2 = [];
              const toProbe = [];
              const fallbackKnownByPkg = /* @__PURE__ */ new Map();
              let partialErrors2 = 0;
              for (const item of installed) {
                if (resolvePackageOrigin(item.dir, item.packageName, item.source).isGithub) {
                  githubPackages2.push(item.packageName);
                }
                const cachedProbe = profileProbeMap.get(item.packageName);
                const cachedProbeValid = cachedProbe !== void 0 && cachedProbe.currentVersion === item.currentVersion && now - cachedProbe.checkedAt < PROBE_CACHE_TTL_MS;
                const clientKnownVer = clientRegistryMatches ? readTargetVersion(rawKnown[item.packageName]) : null;
                if (typeof clientKnownVer === "string" && compareSemver(clientKnownVer, item.currentVersion) > 0) {
                  fallbackKnownByPkg.set(item.packageName, clientKnownVer);
                } else if (cachedProbe?.latestVersion && cachedProbe.currentVersion === item.currentVersion && compareSemver(cachedProbe.latestVersion, item.currentVersion) > 0) {
                  fallbackKnownByPkg.set(item.packageName, cachedProbe.latestVersion);
                }
                if (mode === "startup" && cachedProbeValid) {
                  if (cachedProbe.latestVersion && compareSemver(cachedProbe.latestVersion, item.currentVersion) > 0) {
                    updatable2[item.packageName] = cachedProbe.latestVersion;
                  }
                } else {
                  toProbe.push(item);
                }
              }
              const concurrency = 4;
              let cursor = 0;
              const workers = Array.from({ length: Math.min(concurrency, toProbe.length) }, async () => {
                while (cursor < toProbe.length) {
                  const current = toProbe[cursor++];
                  if (!current) break;
                  try {
                    const { info } = await resolveRemotePackage(
                      current.packageName,
                      current.dir,
                      registryTarget,
                      current.source
                    );
                    const hasUpdate = compareSemver(info.version, current.currentVersion) > 0;
                    if (cacheEpoch === batchEpoch && probeCache.get(cacheKey) === profileProbeMap) {
                      profileProbeMap.set(current.packageName, {
                        currentVersion: current.currentVersion,
                        latestVersion: hasUpdate ? info.version : null,
                        checkedAt: Date.now()
                      });
                    }
                    if (hasUpdate) {
                      updatable2[current.packageName] = info.version;
                    }
                  } catch (err) {
                    partialErrors2 += 1;
                    const code = err instanceof RemoteError ? err.errorCode : ERROR_CODES.offline;
                    logWarning(
                      ctx,
                      `Batch check failed for ${current.packageName} on ${safeRegistryUrl(registryTarget.url) || "registry"}: ${err?.message || "network error"}`
                    );
                    if (code === ERROR_CODES.offline || code === ERROR_CODES.timeout) {
                      const preserved = fallbackKnownByPkg.get(current.packageName);
                      if (preserved) {
                        updatable2[current.packageName] = preserved;
                      }
                    }
                  }
                }
              });
              await Promise.all(workers);
              return { updatable: updatable2, githubPackages: githubPackages2, partialErrors: partialErrors2 };
            };
            let task = mode === "startup" ? inFlightByKey.get(flightKey) : void 0;
            if (!task) {
              const created = runBatch().finally(() => {
                if (inFlightByKey.get(flightKey) === created) {
                  inFlightByKey.delete(flightKey);
                }
              });
              task = created;
              inFlightByKey.set(flightKey, created);
            }
            const { updatable, githubPackages, partialErrors } = await task;
            const result = {
              ok: true,
              updatable,
              githubPackages,
              registry: safeRegistryUrl(registryTarget.url),
              alwaysShowDetailButton: settings.alwaysShowDetailButton,
              ...partialErrors > 0 ? { partialErrors } : {}
            };
            return jsonResponse(result);
          } catch (error) {
            const errorCode = error instanceof RemoteError ? error.errorCode : ERROR_CODES.unknown;
            logWarning(ctx, `Batch check-all failed: ${error?.message || "unknown"}`);
            return errorResponse(
              { updatable: {} },
              errorCode,
              redactSecrets(error?.message || "\u6279\u91CF\u68C0\u67E5\u66F4\u65B0\u5931\u8D25")
            );
          }
        }
      }),
      "dsh-plugins-update: check-all route"
    );
    scopeCtx.effect(
      () => registerFetch({
        path: UPDATE_PATH,
        methods: ["POST"],
        requestBody: "buffered",
        fetch: async (req) => {
          const rejected = verifyUpdaterRequest(req);
          if (rejected) return rejected;
          let packageName = "";
          try {
            const body = await parseJsonBody(req);
            packageName = readPackageName(body?.packageName) ?? "";
            if (!packageName) {
              return errorResponse(
                { packageName: "" },
                ERROR_CODES.invalidPackageName,
                "packageName \u5FC5\u987B\u662F\u5408\u6CD5\u7684 npm \u5305\u540D",
                400
              );
            }
            const targetVersion = readTargetVersion(body?.targetVersion);
            if (targetVersion === null) {
              return errorResponse(
                { packageName },
                ERROR_CODES.invalidTargetVersion,
                "targetVersion \u5FC5\u987B\u662F\u5408\u6CD5\u7684\u8BED\u4E49\u5316\u7248\u672C",
                400
              );
            }
            const profile = resolveActiveProfile(ctx, packageName);
            if (!existsSync2(join2(profile.dir, "package.json"))) {
              return errorResponse({ packageName }, ERROR_CODES.profileNotFound, "\u627E\u4E0D\u5230\u53EF\u7528\u7684 DSH profile \u76EE\u5F55");
            }
            const bundle = await readBundleInfo(ctx, packageName);
            const deps = readProfileDependencies(profile.dir);
            const declaredInProfile = Object.prototype.hasOwnProperty.call(deps, packageName);
            const diskVersion = readInstalledVersion(profile.dir, packageName);
            const blocked = bundleGuardError(packageName, bundle, { declaredInProfile, diskVersion });
            if (blocked) return errorResponse({ packageName }, blocked.errorCode, blocked.error);
            if (runningProfiles.has(profile.dir) || isProfileWriteLocked(profile.dir)) {
              return errorResponse({ packageName }, ERROR_CODES.installInProgress, "\u53E6\u4E00\u4E2A\u63D2\u4EF6\u6216\u539F\u751F\u5B89\u88C5\u4EFB\u52A1\u6B63\u5728\u8FDB\u884C\uFF0C\u8BF7\u7A0D\u540E\u518D\u8BD5");
            }
            runningProfiles.add(profile.dir);
            let deferLockRelease = false;
            try {
              const outcome = await performUpdate(
                ctx,
                config,
                profile,
                {
                  packageName,
                  targetVersion,
                  hostBundleSource: declaredInProfile ? deps[packageName] : bundle?.source
                },
                refreshAfterInstall,
                () => invalidateProfileCaches(profile.dir),
                () => runningProfiles.delete(profile.dir)
              );
              deferLockRelease = outcome.deferLockRelease === true;
              return jsonResponse(outcome.result);
            } finally {
              if (!deferLockRelease) {
                runningProfiles.delete(profile.dir);
              }
            }
          } catch (error) {
            const errorCode = error instanceof RemoteError ? error.errorCode : ERROR_CODES.unknown;
            logWarning(ctx, `Update failed for ${packageName || "unknown"}: ${error?.message || "unknown"}`);
            return errorResponse(
              { packageName },
              errorCode,
              redactSecrets(error?.message || "\u66F4\u65B0\u5931\u8D25")
            );
          }
        }
      }),
      "dsh-plugins-update: update route"
    );
  };
  const immediateConn = getService(ctx, ["connection"]);
  if (immediateConn) {
    registerRoutes(immediateConn, ctx);
  } else if (typeof ctx.inject === "function") {
    ctx.inject(["connection"], (connCtx) => {
      registerRoutes(getService(connCtx, ["connection"]), connCtx);
    });
  }
}
export {
  Config,
  apply,
  inject,
  name
};
