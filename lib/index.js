// src/index.ts
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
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
  forbidden: "forbidden",
  unknown: "unknown"
};
function isOfficialPackageName(packageName) {
  return typeof packageName === "string" && packageName.startsWith(OFFICIAL_PACKAGE_PREFIX);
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
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (!parsed.pathname.endsWith("/")) parsed.pathname += "/";
  parsed.hash = "";
  parsed.search = "";
  return parsed.href;
}
function resolveRegistryUrl(registry) {
  if (!registry || registry === "npmjs") return OFFICIAL_REGISTRY;
  if (registry === "npmmirror") return DOMESTIC_REGISTRY;
  return normalizeRegistryUrl(registry) ?? OFFICIAL_REGISTRY;
}
function parseSemver(input) {
  const match = String(input || "").trim().replace(/^[v^~]/, "").match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/);
  if (!match) return null;
  return {
    core: [Number(match[1]), Number(match[2]), Number(match[3])],
    prerelease: match[4] ? match[4].split(".") : []
  };
}
function compareSemver(left, right) {
  const a = parseSemver(left);
  const b = parseSemver(right);
  if (!a || !b) return left === right ? 0 : left > right ? 1 : -1;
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

// src/index.ts
var name = PLUGIN_NAME;
var inject = [];
var PACKAGE_NAME_PATTERN = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;
var PROFILE_NAME_PATTERN = /^[a-zA-Z0-9._-]+$/;
var INSTALL_TIMEOUT_MS = 18e4;
var ROLLBACK_TIMEOUT_MS = 6e4;
var CHECK_TIMEOUT_MS = 12e3;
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
            url: Schema.string().default("")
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
    url: normalizeRegistryUrl(typeof item?.url === "string" ? item.url : "") ?? ""
  })).filter((item) => !!item.url) : [];
  return {
    registry: typeof registryRaw === "string" && registryRaw.trim() ? registryRaw.trim() : "npmjs",
    customRegistries,
    fallbackToOfficial: readField(config?.fallbackToOfficial, true),
    alwaysShowDetailButton: readField(config?.alwaysShowDetailButton, false)
  };
}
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
  const version = trimmed.replace(/^[v^~]/, "");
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
  return String(input || "").replace(/\/\/[^/@\s]+:[^/@\s]+@/g, "//***:***@").replace(/(token|password|secret)=([^&\s]+)/gi, "$1=***");
}
function safeRegistryUrl(url) {
  if (!url) return void 0;
  try {
    const parsed = new URL(url);
    parsed.username = "";
    parsed.password = "";
    return parsed.href;
  } catch {
    return url;
  }
}
function profileCandidates() {
  const dshHome = process.env.DSH_HOME || join(homedir(), ".dsh");
  const profilesDir = join(dshHome, "profiles");
  const rawPreferred = (process.env.DSH_PROFILE || "").trim();
  const preferred = rawPreferred && PROFILE_NAME_PATTERN.test(rawPreferred) ? rawPreferred : "";
  const names = [...new Set([preferred, "desktop", "default", "web"].filter(Boolean))];
  const candidates = names.map((profileName) => ({ dir: join(profilesDir, profileName), profileName })).filter((candidate) => existsSync(join(candidate.dir, "package.json")));
  if (candidates.length === 0) candidates.push({ dir: join(profilesDir, "desktop"), profileName: "desktop" });
  return candidates;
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
function resolveProfileDir(packageName) {
  const candidates = profileCandidates();
  if (packageName) {
    const owner = candidates.find(
      (candidate) => Object.prototype.hasOwnProperty.call(readProfileDependencies(candidate.dir), packageName)
    );
    if (owner) return owner;
  }
  return candidates.find((candidate) => candidate.profileName === "desktop") ?? candidates[0];
}
function getService(ctx, names) {
  for (const service of names) {
    try {
      const direct = ctx?.get?.(service);
      if (direct !== void 0) return direct;
    } catch {
    }
    try {
      const rootSvc = ctx?.root?.get?.(service);
      if (rootSvc !== void 0) return rootSvc;
    } catch {
    }
  }
  return void 0;
}
async function readAllBundles(ctx) {
  for (const service of ["pluginManager", "plugin-manager"]) {
    for (const scope of [ctx, ctx?.root]) {
      try {
        const manager = scope?.get?.(service);
        if (typeof manager?.listBundles !== "function") continue;
        const bundles = await manager.listBundles();
        if (Array.isArray(bundles)) return bundles;
      } catch {
      }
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
  const profiles = profileCandidates().map((candidate) => ({
    ...candidate,
    deps: readProfileDependencies(candidate.dir)
  }));
  const primaryProfile = profiles.find((p) => p.profileName === "desktop") ?? profiles[0];
  const manifestDepsByPackage = /* @__PURE__ */ new Map();
  for (const candidate of profiles) {
    for (const [depName, spec] of Object.entries(candidate.deps)) {
      if (!manifestDepsByPackage.has(depName) && typeof spec === "string") {
        manifestDepsByPackage.set(depName, spec);
      }
    }
  }
  const candidateNames = /* @__PURE__ */ new Set([...manifestDepsByPackage.keys(), ...bundleMap.keys()]);
  const result = [];
  for (const rawName of candidateNames) {
    const packageName = readPackageName(rawName);
    if (!packageName || isOfficialPackageName(packageName)) continue;
    const bundle = bundleMap.get(packageName);
    if (bundle?.official === true) continue;
    const declaredSpec = manifestDepsByPackage.get(packageName);
    if (!declaredSpec && bundle?.installed === false) continue;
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
function isDeclaredInProfile(packageName) {
  const { dir } = resolveProfileDir(packageName);
  return Object.prototype.hasOwnProperty.call(readProfileDependencies(dir), packageName);
}
function bundleGuardError(packageName, bundle) {
  if (bundle?.official === true || isOfficialPackageName(packageName)) {
    return {
      error: "\u5B98\u65B9\u63D2\u4EF6\u7531 DSH \u81EA\u5E26\u7684\u66F4\u65B0\u5165\u53E3\u7BA1\u7406\uFF0C\u8BF7\u4F7F\u7528\u63D2\u4EF6\u9875\u53F3\u4E0A\u89D2\u7684\u300C\u66F4\u65B0\u300D\u6309\u94AE",
      errorCode: ERROR_CODES.officialPlugin
    };
  }
  if (bundle?.installed === false && !isDeclaredInProfile(packageName)) {
    return { error: "\u8BE5\u63D2\u4EF6\u672A\u5B89\u88C5\u5230\u5F53\u524D profile\uFF0C\u65E0\u6CD5\u66F4\u65B0", errorCode: ERROR_CODES.notInstalled };
  }
  return void 0;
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
var RemoteError = class extends Error {
  errorCode;
  constructor(errorCode, message) {
    super(message);
    this.errorCode = errorCode;
  }
};
function encodePackageName(packageName) {
  return encodeURIComponent(packageName).replace(/^%40/i, "@");
}
async function fetchJson(url, timeoutMs = CHECK_TIMEOUT_MS, externalSignal, accept = "application/json") {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const signal = externalSignal ? AbortSignal.any([controller.signal, externalSignal]) : controller.signal;
  try {
    const parsed = new URL(url);
    const headers = {
      accept,
      "user-agent": PLUGIN_NAME
    };
    if (parsed.username || parsed.password) {
      const credentials = `${decodeURIComponent(parsed.username)}:${decodeURIComponent(parsed.password)}`;
      headers.authorization = `Basic ${Buffer.from(credentials).toString("base64")}`;
      parsed.username = "";
      parsed.password = "";
    }
    const response = await fetch(parsed.href, { headers, signal });
    if (!response.ok) throw new RemoteError(ERROR_CODES.offline, `HTTP ${response.status}`);
    return await response.json();
  } catch (error) {
    if (error instanceof RemoteError) throw error;
    if (controller.signal.aborted) throw new RemoteError(ERROR_CODES.timeout, "\u68C0\u67E5\u66F4\u65B0\u8D85\u65F6");
    if (externalSignal?.aborted || error?.name === "AbortError") throw error;
    throw new RemoteError(ERROR_CODES.offline, redactSecrets(error?.message || "\u7F51\u7EDC\u8BF7\u6C42\u5931\u8D25"));
  } finally {
    clearTimeout(timer);
  }
}
async function fetchNpmLatest(packageName, registry) {
  const data = await fetchJson(
    `${registry}${encodePackageName(packageName)}`,
    CHECK_TIMEOUT_MS,
    void 0,
    "application/vnd.npm.install-v1+json, application/json;q=0.9"
  );
  const version = data?.["dist-tags"]?.latest;
  if (typeof version !== "string" || !version.trim()) {
    throw new RemoteError(ERROR_CODES.offline, "\u66F4\u65B0\u6E90\u672A\u8FD4\u56DE\u6700\u65B0\u7248\u672C\u53F7");
  }
  return {
    version: version.trim(),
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
    const data = await fetchJson(url, CHECK_TIMEOUT_MS, controller.signal);
    if (typeof data?.version !== "string" || !data.version.trim()) {
      throw new RemoteError(ERROR_CODES.offline, "GitHub \u4ED3\u5E93 package.json \u7F3A\u5C11\u7248\u672C\u53F7");
    }
    return {
      version: data.version.trim(),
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
async function resolveRemotePackage(packageName, profileDir, settings, hostBundleSource) {
  const origin = resolvePackageOrigin(profileDir, packageName, hostBundleSource);
  const registry = resolveRegistryUrl(settings.registry);
  if (origin.isGithub && origin.github) {
    const info2 = await fetchGithubPackageJson(origin.github);
    return { info: info2, origin, registry };
  }
  const info = await fetchNpmLatest(packageName, registry);
  return { info, origin, registry };
}
function desktopCliCandidates() {
  const candidates = [];
  const override = process.env.DSH_CLI_JS?.trim();
  if (override) candidates.push(override);
  const appRel = join("app.asar", "dsh", "node_modules", "@deepseek-ai", "dsh-desktop-host", "lib", "cli.js");
  const cliRel = join("resources", appRel);
  const execDir = process.execPath ? dirname(process.execPath) : "";
  if (execDir) {
    candidates.push(join(execDir, cliRel));
    candidates.push(join(execDir, "..", "Resources", appRel));
  }
  if (process.env.LOCALAPPDATA) candidates.push(join(process.env.LOCALAPPDATA, "Programs", "DeepSeek Harness", cliRel));
  return candidates;
}
function pnpmCandidates() {
  const candidates = [];
  const override = process.env.DSH_PNPM_JS?.trim();
  if (override) candidates.push(override);
  const runtimeRel = join("runtime", "primary-runtime", "dependencies", "pnpm", "bin", "pnpm.mjs");
  const rel = join("resources", runtimeRel);
  const execDir = process.execPath ? dirname(process.execPath) : "";
  if (execDir) {
    candidates.push(join(execDir, rel));
    candidates.push(join(execDir, "..", "Resources", runtimeRel));
    candidates.push(join(execDir, "..", rel));
  }
  const dshHome = process.env.DSH_HOME?.trim() || join(homedir(), ".dsh");
  candidates.push(join(dshHome, "dsh-runtimes", "dsh-primary-runtime", "dependencies", "pnpm", "bin", "pnpm.mjs"));
  if (process.env.LOCALAPPDATA) candidates.push(join(process.env.LOCALAPPDATA, "Programs", "DeepSeek Harness", rel));
  return candidates;
}
function createChildEnv(registry) {
  const env = {
    ELECTRON_RUN_AS_NODE: "1",
    GIT_TERMINAL_PROMPT: "0",
    npm_config_update_notifier: "false",
    pnpm_config_update_notifier: "false",
    npm_config_fund: "false",
    npm_config_audit: "false"
  };
  for (const key of ALLOWED_CHILD_ENV_KEYS) {
    const val = process.env[key];
    if (typeof val === "string") env[key] = val;
  }
  if (registry) env.npm_config_registry = registry;
  return env;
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
  const newScalar = formatWorkspaceExcludeScalar(`${packageName}@${targetVersion}`);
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
      if (m.exactAll || m.versions && m.versions.includes(targetVersion)) {
        return existingContent;
      }
      nextItems.push(`${packageName}@${[...m.versions || [], targetVersion].join(" || ")}`);
    }
    if (!matched) nextItems.push(`${packageName}@${targetVersion}`);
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
  for (const item of listItems) {
    const m = matchWorkspaceExcludeEntry(item.entry, packageName);
    if (!m) continue;
    if (m.exactAll || m.versions && m.versions.includes(targetVersion)) {
      return existingContent;
    }
    const merged = formatWorkspaceExcludeScalar(`${packageName}@${[...m.versions || [], targetVersion].join(" || ")}`);
    lines[item.index] = `${item.indent}- ${merged}`;
    return lines.join(eol);
  }
  const indent = listItems[0]?.indent || "  ";
  lines.splice(blockEndIdx + 1, 0, `${indent}- ${newScalar}`);
  return lines.join(eol);
}
function writeTargetedReleaseAgeExemption(profileDir, packageName, targetVersion) {
  const workspacePath = join(profileDir, "pnpm-workspace.yaml");
  const existing = existsSync(workspacePath) ? readFileSync(workspacePath, "utf8") : null;
  const next = applyMinimumReleaseAgeExemptionYaml(existing, packageName, targetVersion);
  if (next !== existing) {
    writeFileAtomicSync(workspacePath, next);
  }
}
function buildInstallCommand(profileName, spec, registry) {
  if (!PROFILE_NAME_PATTERN.test(profileName)) {
    return { error: "profile \u540D\u79F0\u4E0D\u5408\u6CD5" };
  }
  if (!spec || spec.startsWith("-")) {
    return { error: "\u5B89\u88C5\u89C4\u683C\u4E0D\u5408\u6CD5" };
  }
  const env = createChildEnv(registry);
  const extraArgs = ["--config.update-notifier=false"];
  const cliJs = desktopCliCandidates().find((candidate) => existsSync(candidate));
  if (cliJs) {
    return {
      command: process.execPath,
      args: ["--expose-internals", cliJs, "plugin", "--profile", profileName, "add", spec, `--registry=${registry}`, ...extraArgs],
      env
    };
  }
  const pnpmJs = pnpmCandidates().find((candidate) => existsSync(candidate));
  if (pnpmJs) {
    return {
      command: process.execPath,
      args: ["--expose-internals", pnpmJs, "add", spec, "--ignore-scripts", `--registry=${registry}`, ...extraArgs],
      env
    };
  }
  return { error: "\u627E\u4E0D\u5230 DSH CLI \u6216 pnpm\uFF0C\u65E0\u6CD5\u6267\u884C\u5B89\u88C5" };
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
function spawnInstall(profileDir, profileName, spec, registry) {
  const plan = buildInstallCommand(profileName, spec, registry);
  if ("error" in plan) return Promise.resolve({ ok: false, output: "", error: plan.error, timedOut: false });
  return spawnCommand(plan.command, plan.args, profileDir, plan.env, INSTALL_TIMEOUT_MS);
}
function isSupplyChainPolicyFailure(output) {
  return /ERR_PNPM_NO_MATURE_MATCHING_VERSION|ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION|minimumReleaseAge/i.test(
    output || ""
  );
}
async function installWithPolicyFallback(profileDir, profileName, packageName, targetVersion, isGithub, spec, registry) {
  const attempt = await spawnInstall(profileDir, profileName, spec, registry);
  if (!attempt.ok && !attempt.timedOut && !isGithub && isSupplyChainPolicyFailure(attempt.output)) {
    writeTargetedReleaseAgeExemption(profileDir, packageName, targetVersion);
    return spawnInstall(profileDir, profileName, spec, registry);
  }
  return attempt;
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
  try {
    if (snapshot.manifest !== null) writeFileAtomicSync(join(profileDir, "package.json"), snapshot.manifest);
    if (snapshot.lockfile !== null) writeFileAtomicSync(join(profileDir, "pnpm-lock.yaml"), snapshot.lockfile);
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
async function alignNodeModulesAfterRollback(profileDir) {
  const pnpmJs = pnpmCandidates().find((candidate) => existsSync(candidate));
  if (!pnpmJs) return "skipped";
  const result = await spawnCommand(
    process.execPath,
    [
      "--expose-internals",
      pnpmJs,
      "install",
      "--frozen-lockfile",
      "--prefer-offline",
      "--ignore-scripts",
      "--config.update-notifier=false"
    ],
    profileDir,
    createChildEnv(),
    ROLLBACK_TIMEOUT_MS
  );
  return result.ok ? "aligned" : "failed";
}
async function rollbackAfterFailure(profileDir, packageName, previousVersion, snapshot, forceAlign) {
  const restored = restoreSnapshot(profileDir, snapshot);
  if (!restored) return "failed";
  if (snapshot.lockfile === null) return "restored";
  const versionAfterRestore = readInstalledVersion(profileDir, packageName);
  const drifted = forceAlign || Boolean(previousVersion) && versionAfterRestore !== previousVersion;
  if (!drifted) return "restored";
  const alignment = await alignNodeModulesAfterRollback(profileDir);
  return alignment === "failed" ? "failed" : "restored";
}
async function performUpdate(config, profile, params, refresh) {
  const { packageName } = params;
  const { dir: profileDir, profileName } = profile;
  const settings = readSettings(config);
  const origin = resolvePackageOrigin(profileDir, packageName, params.hostBundleSource);
  const currentVersion = readInstalledVersion(profileDir, packageName);
  let registryUsed = resolveRegistryUrl(settings.registry);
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
  if (!targetVersion) {
    return { ok: false, packageName, error: "\u65E0\u6CD5\u786E\u5B9A\u76EE\u6807\u7248\u672C", errorCode: ERROR_CODES.invalidTargetVersion };
  }
  const snapshot = captureSnapshot(profileDir);
  let attempt = await installWithPolicyFallback(
    profileDir,
    profileName,
    packageName,
    targetVersion,
    origin.isGithub,
    spec,
    registryUsed
  );
  if (!attempt.ok && !attempt.timedOut && !isSupplyChainPolicyFailure(attempt.output) && settings.fallbackToOfficial && normalizeRegistryUrl(registryUsed) !== OFFICIAL_REGISTRY) {
    registryUsed = OFFICIAL_REGISTRY;
    attempt = await installWithPolicyFallback(
      profileDir,
      profileName,
      packageName,
      targetVersion,
      origin.isGithub,
      spec,
      registryUsed
    );
  }
  if (!attempt.ok) {
    const rollback = await rollbackAfterFailure(profileDir, packageName, currentVersion, snapshot, false);
    return {
      ok: false,
      packageName,
      targetVersion,
      source: origin.declaredSpec,
      rollback,
      error: attempt.timedOut ? "\u66F4\u65B0\u8D85\u65F6\uFF0C\u5DF2\u4E2D\u6B62\u5B89\u88C5" : attempt.error || "\u5B89\u88C5\u5931\u8D25",
      errorCode: attempt.timedOut ? ERROR_CODES.timeout : ERROR_CODES.installFailed
    };
  }
  const installedVersion = readInstalledVersion(profileDir, packageName);
  const verified = installedVersion !== void 0 && compareSemver(installedVersion, targetVersion) >= 0;
  if (!verified) {
    const rollback = await rollbackAfterFailure(profileDir, packageName, currentVersion, snapshot, true);
    return {
      ok: false,
      packageName,
      targetVersion,
      source: origin.declaredSpec,
      rollback,
      error: `\u5B89\u88C5\u540E\u6821\u9A8C\u672A\u901A\u8FC7\uFF1A\u671F\u671B ${targetVersion}\uFF0C\u5B9E\u9645 ${installedVersion || "\u672A\u77E5"}`,
      errorCode: ERROR_CODES.verificationFailed
    };
  }
  const selfUpdate = packageName === PLUGIN_NAME;
  if (selfUpdate) {
    const timer = setTimeout(() => void refresh(), 1500);
    timer.unref?.();
  } else {
    try {
      await refresh();
    } catch {
    }
  }
  return {
    ok: true,
    packageName,
    targetVersion: installedVersion,
    source: origin.declaredSpec,
    rollback: "not-needed"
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
      const root = ctx.root;
      if (root && root !== ctx && typeof root.emit === "function") {
        root.emit("plugin-manager/changed", { reason: "install" });
      }
    } catch {
    }
  };
  const runningProfiles = /* @__PURE__ */ new Set();
  let inFlightCheckAll = null;
  ctx.on?.("plugin-manager/changed", () => {
    inFlightCheckAll = null;
  });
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
            const bundle = await readBundleInfo(ctx, packageName);
            const blocked = bundleGuardError(packageName, bundle);
            if (blocked) return errorResponse({ packageName, hasUpdate: false }, blocked.errorCode, blocked.error);
            const { dir } = resolveProfileDir(packageName);
            const currentVersion = readInstalledVersion(dir, packageName) || body?.currentVersion || "0.0.0";
            const settings = readSettings(config);
            const { info, origin, registry } = await resolveRemotePackage(
              packageName,
              dir,
              settings,
              bundle?.source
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
            const force = body?.force === true;
            const reconcile = body?.reconcile === true;
            const rawKnown = body?.knownUpdates && typeof body.knownUpdates === "object" ? body.knownUpdates : {};
            const runBatch = async () => {
              const installed = await listInstalledThirdPartyPackages(ctx);
              const settings2 = readSettings(config);
              const updatable2 = {};
              const toProbe = [];
              for (const item of installed) {
                const knownVer = !force ? readTargetVersion(rawKnown[item.packageName]) : void 0;
                if (typeof knownVer === "string" && compareSemver(knownVer, item.currentVersion) > 0) {
                  updatable2[item.packageName] = knownVer;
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
                      settings2,
                      current.source
                    );
                    if (compareSemver(info.version, current.currentVersion) > 0) {
                      updatable2[current.packageName] = info.version;
                    }
                  } catch {
                  }
                }
              });
              await Promise.all(workers);
              return updatable2;
            };
            let task;
            if (!force && !reconcile && inFlightCheckAll) {
              task = inFlightCheckAll;
            } else {
              task = runBatch().finally(() => {
                if (inFlightCheckAll === task) inFlightCheckAll = null;
              });
              inFlightCheckAll = task;
            }
            const updatable = await task;
            const settings = readSettings(config);
            const result = {
              ok: true,
              updatable,
              registry: safeRegistryUrl(resolveRegistryUrl(settings.registry)),
              alwaysShowDetailButton: settings.alwaysShowDetailButton
            };
            return jsonResponse(result);
          } catch (error) {
            const errorCode = error instanceof RemoteError ? error.errorCode : ERROR_CODES.unknown;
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
              return errorResponse({ packageName: "" }, ERROR_CODES.invalidPackageName, "packageName \u5FC5\u987B\u662F\u5408\u6CD5\u7684 npm \u5305\u540D", 400);
            }
            const targetVersion = readTargetVersion(body?.targetVersion);
            if (targetVersion === null) {
              return errorResponse({ packageName }, ERROR_CODES.invalidTargetVersion, "targetVersion \u5FC5\u987B\u662F\u5408\u6CD5\u7684\u8BED\u4E49\u5316\u7248\u672C", 400);
            }
            const bundle = await readBundleInfo(ctx, packageName);
            const blocked = bundleGuardError(packageName, bundle);
            if (blocked) return errorResponse({ packageName }, blocked.errorCode, blocked.error);
            const profile = resolveProfileDir(packageName);
            if (!existsSync(join(profile.dir, "package.json"))) {
              return errorResponse({ packageName }, ERROR_CODES.profileNotFound, "\u627E\u4E0D\u5230\u53EF\u7528\u7684 DSH profile \u76EE\u5F55");
            }
            if (runningProfiles.has(profile.dir)) {
              return errorResponse({ packageName }, ERROR_CODES.installInProgress, "\u53E6\u4E00\u4E2A\u63D2\u4EF6\u6B63\u5728\u66F4\u65B0\uFF0C\u8BF7\u7A0D\u540E\u518D\u8BD5");
            }
            runningProfiles.add(profile.dir);
            try {
              const result = await performUpdate(
                config,
                profile,
                {
                  packageName,
                  targetVersion,
                  hostBundleSource: bundle?.source
                },
                refreshAfterInstall
              );
              return jsonResponse(result);
            } finally {
              runningProfiles.delete(profile.dir);
            }
          } catch (error) {
            return errorResponse(
              { packageName },
              error instanceof RemoteError ? error.errorCode : ERROR_CODES.unknown,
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
      registerRoutes(connCtx?.get?.("connection") ?? connCtx?.connection, connCtx);
    });
  }
}
export {
  Config,
  apply,
  applyMinimumReleaseAgeExemptionYaml,
  inject,
  name
};
