import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import Schema from '@deepseek-ai/schemastery';
import {
  CHECK_ALL_PATH,
  CHECK_PATH,
  ERROR_CODES,
  OFFICIAL_REGISTRY,
  PLUGIN_NAME,
  UPDATE_PATH,
  UPDATER_REQUEST_HEADER,
  compareSemver,
  isOfficialPackageName,
  normalizeRegistryUrl,
  parseSemver,
  resolveRegistryUrl,
  type CheckAllResult,
  type CheckUpdateResult,
  type CustomRegistry,
  type DoUpdateParams,
  type DoUpdateResult,
  type ErrorCode,
  type PluginSettings
} from './types.js';

export const name = PLUGIN_NAME;
// Keep inject empty so delayed or renamed host services never stall startup.
export const inject: string[] = [];

const PACKAGE_NAME_PATTERN = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;
const PROFILE_NAME_PATTERN = /^[a-zA-Z0-9._-]+$/;
const INSTALL_TIMEOUT_MS = 180_000;
const ROLLBACK_TIMEOUT_MS = 60_000;
const CHECK_TIMEOUT_MS = 12_000;
const OUTPUT_LIMIT = 8_000;

const ALLOWED_CHILD_ENV_KEYS = [
  'PATH',
  'Path',
  'PATHEXT',
  'SystemRoot',
  'SYSTEMROOT',
  'SystemDrive',
  'WINDIR',
  'windir',
  'COMSPEC',
  'ComSpec',
  'TEMP',
  'TMP',
  'TMPDIR',
  'HOME',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'APPDATA',
  'LOCALAPPDATA',
  'ProgramData',
  'ProgramFiles',
  'ProgramFiles(x86)',
  'CommonProgramFiles',
  'USERNAME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TZ',
  'XDG_CACHE_HOME',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
  'PNPM_HOME',
  'PNPM_STORE_DIR',
  'NPM_CONFIG_CACHE',
  'npm_config_cache',
  'DSH_HOME',
  'DSH_PROFILE',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS',
  'REQUESTS_CA_BUNDLE',
  'CURL_CA_BUNDLE'
] as const;

function live<T>(schema: T): T {
  const s = schema as any;
  return typeof s?.volatile === 'function' ? s.volatile() : schema;
}

function createConfigSchema(): Schema<any> {
  try {
    return Schema.object({
      registry: live(
        Schema.string()
          .default('npmjs')
          .description('第三方插件更新源：npmjs（npm 官方）/ npmmirror（国内镜像）/ 自定义源 URL；Update registry: npmjs | npmmirror | custom URL')
      ),
      customRegistries: live(
        Schema.array(
          Schema.object({
            name: Schema.string().default(''),
            url: Schema.string().default('')
          })
        )
          .default([])
          .description('自定义更新源列表 / Custom update registries')
      ),
      fallbackToOfficial: live(
        Schema.boolean()
          .default(true)
          .description('非官方源安装失败时，自动改用 npm 官方源重试一次 / Retry once on npm official after a non-official registry fails')
      ),
      alwaysShowDetailButton: live(
        Schema.boolean()
          .default(false)
          .description('始终在插件详情页显示「极速更新」按钮 / Always show the Fast Update button on plugin detail pages')
      )
    });
  } catch {
    return undefined as any;
  }
}

export const Config: Schema<any> = createConfigSchema();

function readField<T>(field: any, fallback: T): T {
  let raw: any = field;
  if (field && typeof field === 'object' && typeof field.get === 'function') {
    try {
      raw = field.get();
    } catch {
      raw = undefined;
    }
  }
  return raw === undefined || raw === null ? fallback : (raw as T);
}

function readSettings(config: any): PluginSettings {
  const registryRaw = readField<string>(config?.registry, 'npmjs');
  const customRaw = readField<any[]>(config?.customRegistries, []);
  const customRegistries: CustomRegistry[] = Array.isArray(customRaw)
    ? customRaw
        .map(item => ({
          name: typeof item?.name === 'string' ? item.name.trim() : '',
          url: normalizeRegistryUrl(typeof item?.url === 'string' ? item.url : '') ?? ''
        }))
        .filter(item => !!item.url)
    : [];
  return {
    registry: typeof registryRaw === 'string' && registryRaw.trim() ? registryRaw.trim() : 'npmjs',
    customRegistries,
    fallbackToOfficial: readField<boolean>(config?.fallbackToOfficial, true),
    alwaysShowDetailButton: readField<boolean>(config?.alwaysShowDetailButton, false)
  };
}

function readPackageName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const packageName = value.trim();
  if (!packageName || packageName.length > 214 || !PACKAGE_NAME_PATTERN.test(packageName)) return undefined;
  return packageName;
}

function readTargetVersion(value: unknown): string | undefined | null {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const version = trimmed.replace(/^[v^~]/, '');
  if (!version || /^[v^~]/.test(version)) return null;
  return parseSemver(version) ? version : null;
}

// --- atomic fs & security helpers -----------------------------------------------------

function writeFileAtomicSync(filePath: string, content: string): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = join(
    dir,
    `.${basename(filePath)}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`
  );
  try {
    writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
    renameSync(tmpPath, filePath);
  } catch (error) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {}
    throw error;
  }
}

function redactSecrets(input: string): string {
  return String(input || '')
    .replace(/\/\/[^/@\s]+:[^/@\s]+@/g, '//***:***@')
    .replace(/(token|password|secret)=([^&\s]+)/gi, '$1=***');
}

function safeRegistryUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const parsed = new URL(url);
    parsed.username = '';
    parsed.password = '';
    return parsed.href;
  } catch {
    return url;
  }
}

// --- profile / package ----------------------------------------------------------------

interface BundleInfo {
  name?: string;
  official?: boolean;
  installed?: boolean;
  availability?: string;
  source?: string;
  removable?: boolean;
  update?: 'registry' | 'git';
}

function profileCandidates(): Array<{ dir: string; profileName: string }> {
  const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh');
  const profilesDir = join(dshHome, 'profiles');
  const rawPreferred = (process.env.DSH_PROFILE || '').trim();
  const preferred = rawPreferred && PROFILE_NAME_PATTERN.test(rawPreferred) ? rawPreferred : '';
  const names = [...new Set([preferred, 'desktop', 'default', 'web'].filter(Boolean))];
  const candidates = names
    .map(profileName => ({ dir: join(profilesDir, profileName), profileName }))
    .filter(candidate => existsSync(join(candidate.dir, 'package.json')));
  if (candidates.length === 0) candidates.push({ dir: join(profilesDir, 'desktop'), profileName: 'desktop' });
  return candidates;
}

function readProfileDependencies(profileDir: string): Record<string, string> {
  const manifestPath = join(profileDir, 'package.json');
  if (!existsSync(manifestPath)) return {};
  try {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    return {
      ...(manifest?.optionalDependencies || {}),
      ...(manifest?.devDependencies || {}),
      ...(manifest?.dependencies || {})
    };
  } catch {
    return {};
  }
}

function resolveProfileDir(packageName?: string): { dir: string; profileName: string } {
  const candidates = profileCandidates();
  if (packageName) {
    const owner = candidates.find(candidate =>
      Object.prototype.hasOwnProperty.call(readProfileDependencies(candidate.dir), packageName)
    );
    if (owner) return owner;
  }
  return candidates.find(candidate => candidate.profileName === 'desktop') ?? candidates[0];
}

function getService(ctx: any, names: string[]): any {
  for (const service of names) {
    try {
      const direct = ctx?.get?.(service);
      if (direct !== undefined) return direct;
    } catch {}
    try {
      const rootSvc = ctx?.root?.get?.(service);
      if (rootSvc !== undefined) return rootSvc;
    } catch {}
  }
  return undefined;
}

async function readAllBundles(ctx: any): Promise<BundleInfo[]> {
  for (const service of ['pluginManager', 'plugin-manager']) {
    for (const scope of [ctx, ctx?.root]) {
      try {
        const manager = scope?.get?.(service);
        if (typeof manager?.listBundles !== 'function') continue;
        const bundles = await manager.listBundles();
        if (Array.isArray(bundles)) return bundles as BundleInfo[];
      } catch {}
    }
  }
  return [];
}

async function readBundleInfo(ctx: any, packageName: string): Promise<BundleInfo | undefined> {
  const bundles = await readAllBundles(ctx);
  return bundles.find((item: any) => item && item.name === packageName);
}

interface InstalledThirdPartyPackage {
  packageName: string;
  dir: string;
  currentVersion: string;
  source?: string;
}

async function listInstalledThirdPartyPackages(ctx: any): Promise<InstalledThirdPartyPackage[]> {
  const bundles = await readAllBundles(ctx);
  const bundleMap = new Map<string, BundleInfo>();
  for (const b of bundles) {
    if (b && typeof b.name === 'string') bundleMap.set(b.name, b);
  }

  const profiles = profileCandidates().map(candidate => ({
    ...candidate,
    deps: readProfileDependencies(candidate.dir)
  }));
  const primaryProfile = profiles.find(p => p.profileName === 'desktop') ?? profiles[0];
  const manifestDepsByPackage = new Map<string, string>();
  for (const candidate of profiles) {
    for (const [depName, spec] of Object.entries(candidate.deps)) {
      if (!manifestDepsByPackage.has(depName) && typeof spec === 'string') {
        manifestDepsByPackage.set(depName, spec);
      }
    }
  }

  const candidateNames = new Set<string>([...manifestDepsByPackage.keys(), ...bundleMap.keys()]);
  const result: InstalledThirdPartyPackage[] = [];
  for (const rawName of candidateNames) {
    const packageName = readPackageName(rawName);
    if (!packageName || isOfficialPackageName(packageName)) continue;
    const bundle = bundleMap.get(packageName);
    if (bundle?.official === true) continue;

    const declaredSpec = manifestDepsByPackage.get(packageName);
    if (!declaredSpec && bundle?.installed === false) continue;

    const owner = profiles.find(p => Object.prototype.hasOwnProperty.call(p.deps, packageName)) ?? primaryProfile;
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

function isDeclaredInProfile(packageName: string): boolean {
  const { dir } = resolveProfileDir(packageName);
  return Object.prototype.hasOwnProperty.call(readProfileDependencies(dir), packageName);
}

function bundleGuardError(packageName: string, bundle: BundleInfo | undefined): { error: string; errorCode: ErrorCode } | undefined {
  if (bundle?.official === true || isOfficialPackageName(packageName)) {
    return {
      error: '官方插件由 DSH 自带的更新入口管理，请使用插件页右上角的「更新」按钮',
      errorCode: ERROR_CODES.officialPlugin
    };
  }
  if (bundle?.installed === false && !isDeclaredInProfile(packageName)) {
    return { error: '该插件未安装到当前 profile，无法更新', errorCode: ERROR_CODES.notInstalled };
  }
  return undefined;
}

function readInstalledVersion(profileDir: string, packageName: string): string | undefined {
  const nodeModulesRoot = resolve(profileDir, 'node_modules');
  const pkgDir = resolve(nodeModulesRoot, packageName);
  const rel = relative(nodeModulesRoot, pkgDir);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return undefined;
  const manifestPath = join(pkgDir, 'package.json');
  try {
    const pkg = JSON.parse(readFileSync(manifestPath, 'utf8'));
    return typeof pkg.version === 'string' && pkg.version.trim() ? pkg.version.trim() : undefined;
  } catch {
    return undefined;
  }
}

interface GithubOrigin {
  owner: string;
  repo: string;
  ref?: string;
  subpath?: string;
}

function parseGithubSource(value?: string): GithubOrigin | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;

  const hashIndex = trimmed.indexOf('#');
  const rawBase = hashIndex >= 0 ? trimmed.slice(0, hashIndex) : trimmed;
  const rawFragment = hashIndex >= 0 ? trimmed.slice(hashIndex + 1).trim() : '';

  const cleaned = rawBase
    .trim()
    .replace(/^git\+/, '')
    .replace(/\.git$/i, '')
    .replace(/\/+$/, '');
  if (!cleaned) return null;

  let owner = '';
  let repo = '';
  const match = cleaned.match(
    /(?:github:|^https?:\/\/github\.com\/|^git@github\.com:|^git:\/\/github\.com\/|^ssh:\/\/git@github\.com\/)([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)/i
  );
  if (match) {
    owner = match[1];
    repo = match[2];
  } else if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(cleaned)) {
    [owner, repo] = cleaned.split('/');
  } else {
    return null;
  }

  let ref: string | undefined;
  let subpath: string | undefined;

  if (rawFragment) {
    const parts = rawFragment
      .split('&')
      .map(s => s.trim())
      .filter(Boolean);
    for (const part of parts) {
      if (part.startsWith('path:')) {
        const normalizedPath = part
          .slice('path:'.length)
          .trim()
          .replace(/\\/g, '/')
          .split('/')
          .filter(seg => seg && seg !== '.' && seg !== '..')
          .join('/');
        if (normalizedPath) subpath = normalizedPath;
      } else if (/^[0-9a-f]{40}$/i.test(part)) {
        // Ignore pinned commit SHA so checks/updates target the default or explicit ref.
      } else if (!part.includes(':') && !part.includes('..') && /^[A-Za-z0-9._/-]+$/.test(part)) {
        ref = part;
      }
    }
  }

  return {
    owner,
    repo,
    ...(ref ? { ref } : {}),
    ...(subpath ? { subpath } : {})
  };
}

interface PackageOrigin {
  isGithub: boolean;
  github?: GithubOrigin;
  declaredSpec?: string;
}

/** Resolve package origin strictly from authoritative local profile manifest or host bundle metadata. */
function resolvePackageOrigin(profileDir: string, packageName: string, hostBundleSource?: string): PackageOrigin {
  const spec = readProfileDependencies(profileDir)[packageName];
  const fromManifest = parseGithubSource(spec);
  if (fromManifest) return { isGithub: true, github: fromManifest, declaredSpec: spec };
  if (!spec && hostBundleSource) {
    const fromHost = parseGithubSource(hostBundleSource);
    if (fromHost) return { isGithub: true, github: fromHost, declaredSpec: hostBundleSource };
  }
  return { isGithub: false, declaredSpec: spec || hostBundleSource };
}

// --- network --------------------------------------------------------------------------

class RemoteError extends Error {
  errorCode: ErrorCode;
  constructor(errorCode: ErrorCode, message: string) {
    super(message);
    this.errorCode = errorCode;
  }
}

function encodePackageName(packageName: string): string {
  return encodeURIComponent(packageName).replace(/^%40/i, '@');
}

async function fetchJson(
  url: string,
  timeoutMs = CHECK_TIMEOUT_MS,
  externalSignal?: AbortSignal,
  accept = 'application/json'
): Promise<any> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const signal = externalSignal ? AbortSignal.any([controller.signal, externalSignal]) : controller.signal;
  try {
    const parsed = new URL(url);
    const headers: Record<string, string> = {
      accept,
      'user-agent': PLUGIN_NAME
    };
    if (parsed.username || parsed.password) {
      const credentials = `${decodeURIComponent(parsed.username)}:${decodeURIComponent(parsed.password)}`;
      headers.authorization = `Basic ${Buffer.from(credentials).toString('base64')}`;
      parsed.username = '';
      parsed.password = '';
    }
    const response = await fetch(parsed.href, { headers, signal });
    if (!response.ok) throw new RemoteError(ERROR_CODES.offline, `HTTP ${response.status}`);
    return await response.json();
  } catch (error: any) {
    if (error instanceof RemoteError) throw error;
    if (controller.signal.aborted) throw new RemoteError(ERROR_CODES.timeout, '检查更新超时');
    if (externalSignal?.aborted || error?.name === 'AbortError') throw error;
    throw new RemoteError(ERROR_CODES.offline, redactSecrets(error?.message || '网络请求失败'));
  } finally {
    clearTimeout(timer);
  }
}

interface RemotePackageInfo {
  version: string;
  registry?: string;
  isGithub: boolean;
}

async function fetchNpmLatest(packageName: string, registry: string): Promise<RemotePackageInfo> {
  const data = await fetchJson(
    `${registry}${encodePackageName(packageName)}`,
    CHECK_TIMEOUT_MS,
    undefined,
    'application/vnd.npm.install-v1+json, application/json;q=0.9'
  );
  const version = data?.['dist-tags']?.latest;
  if (typeof version !== 'string' || !version.trim()) {
    throw new RemoteError(ERROR_CODES.offline, '更新源未返回最新版本号');
  }
  return {
    version: version.trim(),
    registry,
    isGithub: false
  };
}

function encodeRefSegments(value: string): string {
  return value
    .split('/')
    .map(seg => encodeURIComponent(seg))
    .join('/');
}

async function fetchGithubPackageJson(github: GithubOrigin): Promise<RemotePackageInfo> {
  const { owner, repo, ref, subpath } = github;
  const targetRef = encodeRefSegments(ref || 'HEAD');
  const pkgPath = subpath ? `${encodeRefSegments(subpath)}/package.json` : 'package.json';
  const urls = [
    `https://cdn.jsdelivr.net/gh/${owner}/${repo}@${targetRef}/${pkgPath}`,
    `https://raw.githubusercontent.com/${owner}/${repo}/${targetRef}/${pkgPath}`
  ];
  const controller = new AbortController();
  const attempts = urls.map(async url => {
    const data = await fetchJson(url, CHECK_TIMEOUT_MS, controller.signal);
    if (typeof data?.version !== 'string' || !data.version.trim()) {
      throw new RemoteError(ERROR_CODES.offline, 'GitHub 仓库 package.json 缺少版本号');
    }
    return {
      version: data.version.trim(),
      isGithub: true
    };
  });
  try {
    return await Promise.any(attempts);
  } catch (error: any) {
    const errors: any[] = Array.isArray(error?.errors) ? error.errors : [];
    const remote =
      errors.find(e => e instanceof RemoteError && e.errorCode !== ERROR_CODES.timeout) ??
      errors.find(e => e instanceof RemoteError);
    throw remote ?? new RemoteError(ERROR_CODES.offline, '无法读取 GitHub 仓库版本信息');
  } finally {
    controller.abort();
  }
}

async function resolveRemotePackage(
  packageName: string,
  profileDir: string,
  settings: PluginSettings,
  hostBundleSource?: string
): Promise<{ info: RemotePackageInfo; origin: PackageOrigin; registry: string }> {
  const origin = resolvePackageOrigin(profileDir, packageName, hostBundleSource);
  const registry = resolveRegistryUrl(settings.registry);
  if (origin.isGithub && origin.github) {
    const info = await fetchGithubPackageJson(origin.github);
    return { info, origin, registry };
  }
  const info = await fetchNpmLatest(packageName, registry);
  return { info, origin, registry };
}

// --- install --------------------------------------------------------------------------

function desktopCliCandidates(): string[] {
  const candidates: string[] = [];
  const override = process.env.DSH_CLI_JS?.trim();
  if (override) candidates.push(override);
  const appRel = join('app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js');
  const cliRel = join('resources', appRel);
  const execDir = process.execPath ? dirname(process.execPath) : '';
  if (execDir) {
    candidates.push(join(execDir, cliRel));
    candidates.push(join(execDir, '..', 'Resources', appRel));
  }
  if (process.env.LOCALAPPDATA) candidates.push(join(process.env.LOCALAPPDATA, 'Programs', 'DeepSeek Harness', cliRel));
  return candidates;
}

function pnpmCandidates(): string[] {
  const candidates: string[] = [];
  const override = process.env.DSH_PNPM_JS?.trim();
  if (override) candidates.push(override);
  const runtimeRel = join('runtime', 'primary-runtime', 'dependencies', 'pnpm', 'bin', 'pnpm.mjs');
  const rel = join('resources', runtimeRel);
  const execDir = process.execPath ? dirname(process.execPath) : '';
  if (execDir) {
    candidates.push(join(execDir, rel));
    candidates.push(join(execDir, '..', 'Resources', runtimeRel));
    candidates.push(join(execDir, '..', rel));
  }
  const dshHome = process.env.DSH_HOME?.trim() || join(homedir(), '.dsh');
  candidates.push(join(dshHome, 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'pnpm', 'bin', 'pnpm.mjs'));
  if (process.env.LOCALAPPDATA) candidates.push(join(process.env.LOCALAPPDATA, 'Programs', 'DeepSeek Harness', rel));
  return candidates;
}

function createChildEnv(registry?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ELECTRON_RUN_AS_NODE: '1',
    GIT_TERMINAL_PROMPT: '0',
    npm_config_update_notifier: 'false',
    pnpm_config_update_notifier: 'false',
    npm_config_fund: 'false',
    npm_config_audit: 'false'
  };
  for (const key of ALLOWED_CHILD_ENV_KEYS) {
    const val = process.env[key];
    if (typeof val === 'string') env[key] = val;
  }
  if (registry) env.npm_config_registry = registry;
  return env;
}

function formatWorkspaceExcludeScalar(entry: string): string {
  if (/^[A-Za-z0-9][A-Za-z0-9@._/| -]*$/.test(entry) && !entry.includes(' #')) {
    return entry;
  }
  return `"${entry.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function unquoteWorkspaceExcludeScalar(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  return trimmed.replace(/\s+#.*$/, '').trim();
}

function matchWorkspaceExcludeEntry(entry: string, packageName: string): { exactAll: boolean; versions?: string[] } | null {
  if (entry === packageName) return { exactAll: true };
  if (entry.startsWith(`${packageName}@`)) {
    const rawVers = entry.slice(packageName.length + 1).trim();
    const versions = rawVers
      .split(/\s*\|\|\s*/)
      .map(v => v.trim())
      .filter(Boolean);
    return { exactAll: false, versions };
  }
  return null;
}

/** Add a scoped single-package exemption (<packageName>@<targetVersion>) without disabling 24h protection for dependencies. */
export function applyMinimumReleaseAgeExemptionYaml(
  existingContent: string | null,
  packageName: string,
  targetVersion: string
): string {
  const eol = existingContent?.includes('\r\n') ? '\r\n' : '\n';
  const newScalar = formatWorkspaceExcludeScalar(`${packageName}@${targetVersion}`);
  if (!existingContent || !existingContent.trim()) {
    return [`packages:`, `  - .`, ``, `minimumReleaseAgeExclude:`, `  - ${newScalar}`, ``].join(eol);
  }

  const lines = existingContent.split(/\r?\n/);
  const keyLineIdx = lines.findIndex(line => /^minimumReleaseAgeExclude\s*:/.test(line));
  if (keyLineIdx === -1) {
    while (lines.length > 0 && lines[lines.length - 1].trim() === '') {
      lines.pop();
    }
    lines.push('minimumReleaseAgeExclude:', `  - ${newScalar}`, '');
    return lines.join(eol);
  }

  const keyMatch = lines[keyLineIdx].match(/^minimumReleaseAgeExclude\s*:(.*)$/);
  const inlineRaw = (keyMatch?.[1] || '').replace(/\s+#.*$/, '').trim();
  if (inlineRaw.startsWith('[') && inlineRaw.endsWith(']')) {
    const inner = inlineRaw.slice(1, -1).trim();
    const existingItems = inner
      ? inner
          .split(',')
          .map(s => unquoteWorkspaceExcludeScalar(s))
          .filter(Boolean)
      : [];
    let matched = false;
    const nextItems: string[] = [];
    for (const item of existingItems) {
      const m = matchWorkspaceExcludeEntry(item, packageName);
      if (!m) {
        nextItems.push(item);
        continue;
      }
      matched = true;
      if (m.exactAll || (m.versions && m.versions.includes(targetVersion))) {
        return existingContent;
      }
      nextItems.push(`${packageName}@${[...(m.versions || []), targetVersion].join(' || ')}`);
    }
    if (!matched) nextItems.push(`${packageName}@${targetVersion}`);
    lines.splice(keyLineIdx, 1, 'minimumReleaseAgeExclude:', ...nextItems.map(it => `  - ${formatWorkspaceExcludeScalar(it)}`));
    return lines.join(eol);
  }

  const listItems: Array<{ index: number; indent: string; entry: string }> = [];
  let blockEndIdx = keyLineIdx;
  for (let i = keyLineIdx + 1; i < lines.length; i++) {
    const line = lines[i];
    if (/^[^\s#-]/.test(line)) break;
    const itemMatch = line.match(/^(\s*)-\s+(.*)$/);
    if (itemMatch) {
      listItems.push({
        index: i,
        indent: itemMatch[1] || '  ',
        entry: unquoteWorkspaceExcludeScalar(itemMatch[2])
      });
      blockEndIdx = i;
    }
  }

  for (const item of listItems) {
    const m = matchWorkspaceExcludeEntry(item.entry, packageName);
    if (!m) continue;
    if (m.exactAll || (m.versions && m.versions.includes(targetVersion))) {
      return existingContent;
    }
    const merged = formatWorkspaceExcludeScalar(`${packageName}@${[...(m.versions || []), targetVersion].join(' || ')}`);
    lines[item.index] = `${item.indent}- ${merged}`;
    return lines.join(eol);
  }

  const indent = listItems[0]?.indent || '  ';
  lines.splice(blockEndIdx + 1, 0, `${indent}- ${newScalar}`);
  return lines.join(eol);
}

function writeTargetedReleaseAgeExemption(profileDir: string, packageName: string, targetVersion: string): void {
  const workspacePath = join(profileDir, 'pnpm-workspace.yaml');
  const existing = existsSync(workspacePath) ? readFileSync(workspacePath, 'utf8') : null;
  const next = applyMinimumReleaseAgeExemptionYaml(existing, packageName, targetVersion);
  if (next !== existing) {
    writeFileAtomicSync(workspacePath, next);
  }
}

function buildInstallCommand(
  profileName: string,
  spec: string,
  registry: string
): { command: string; args: string[]; env: NodeJS.ProcessEnv } | { error: string } {
  if (!PROFILE_NAME_PATTERN.test(profileName)) {
    return { error: 'profile 名称不合法' };
  }
  if (!spec || spec.startsWith('-')) {
    return { error: '安装规格不合法' };
  }
  const env = createChildEnv(registry);
  const extraArgs = ['--config.update-notifier=false'];
  const cliJs = desktopCliCandidates().find(candidate => existsSync(candidate));
  if (cliJs) {
    return {
      command: process.execPath,
      args: ['--expose-internals', cliJs, 'plugin', '--profile', profileName, 'add', spec, `--registry=${registry}`, ...extraArgs],
      env
    };
  }
  const pnpmJs = pnpmCandidates().find(candidate => existsSync(candidate));
  if (pnpmJs) {
    return {
      command: process.execPath,
      args: ['--expose-internals', pnpmJs, 'add', spec, '--ignore-scripts', `--registry=${registry}`, ...extraArgs],
      env
    };
  }
  return { error: '找不到 DSH CLI 或 pnpm，无法执行安装' };
}

interface InstallAttempt {
  ok: boolean;
  output: string;
  error?: string;
  timedOut: boolean;
}

function killChildTree(child: any): void {
  if (!child || child.exitCode !== null) return;
  if (process.platform === 'win32' && child.pid) {
    try {
      const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        shell: false,
        windowsHide: true,
        stdio: 'ignore'
      });
      killer.on('error', () => {});
      killer.unref?.();
    } catch {}
  }
  try {
    child.kill();
  } catch {}
  try {
    child.kill('SIGKILL');
  } catch {}
}

function spawnCommand(
  command: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number
): Promise<InstallAttempt> {
  return new Promise(resolvePromise => {
    let output = '';
    let settled = false;
    let timedOut = false;
    let timer: NodeJS.Timeout | undefined;
    let forceTimer: NodeJS.Timeout | undefined;

    const append = (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString();
      output = output.length + text.length > OUTPUT_LIMIT ? (output + text).slice(-OUTPUT_LIMIT) : output + text;
    };
    const finish = (ok: boolean, error?: string) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (forceTimer) clearTimeout(forceTimer);
      resolvePromise({ ok, output, error, timedOut });
    };

    let child: any;
    try {
      child = spawn(command, args, {
        cwd,
        shell: false,
        windowsHide: true,
        env
      });
    } catch (error: any) {
      finish(false, redactSecrets(error?.message || '无法启动进程'));
      return;
    }

    child.stdout?.on('data', append);
    child.stderr?.on('data', append);
    child.on('error', (error: any) => finish(false, redactSecrets(error?.message || '进程执行错误')));
    child.on('close', (code: number | null) => {
      if (timedOut) return finish(false, `命令超时（${Math.round(timeoutMs / 1000)} 秒）`);
      if (code === 0) return finish(true);
      finish(false, redactSecrets(`进程退出码 ${code ?? 'unknown'}`));
    });

    timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      killChildTree(child);
      forceTimer = setTimeout(() => finish(false, `命令超时（${Math.round(timeoutMs / 1000)} 秒）`), 10_000);
      forceTimer.unref?.();
    }, timeoutMs);
    timer.unref?.();
  });
}

function spawnInstall(profileDir: string, profileName: string, spec: string, registry: string): Promise<InstallAttempt> {
  const plan = buildInstallCommand(profileName, spec, registry);
  if ('error' in plan) return Promise.resolve({ ok: false, output: '', error: plan.error, timedOut: false });
  return spawnCommand(plan.command, plan.args, profileDir, plan.env, INSTALL_TIMEOUT_MS);
}

function isSupplyChainPolicyFailure(output: string): boolean {
  return /ERR_PNPM_NO_MATURE_MATCHING_VERSION|ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION|minimumReleaseAge/i.test(
    output || ''
  );
}

async function installWithPolicyFallback(
  profileDir: string,
  profileName: string,
  packageName: string,
  targetVersion: string,
  isGithub: boolean,
  spec: string,
  registry: string
): Promise<InstallAttempt> {
  const attempt = await spawnInstall(profileDir, profileName, spec, registry);
  if (!attempt.ok && !attempt.timedOut && !isGithub && isSupplyChainPolicyFailure(attempt.output)) {
    writeTargetedReleaseAgeExemption(profileDir, packageName, targetVersion);
    return spawnInstall(profileDir, profileName, spec, registry);
  }
  return attempt;
}

interface Snapshot {
  manifest: string | null;
  lockfile: string | null;
  workspace: string | null;
}

function captureSnapshot(profileDir: string): Snapshot {
  const manifestPath = join(profileDir, 'package.json');
  const lockfilePath = join(profileDir, 'pnpm-lock.yaml');
  const workspacePath = join(profileDir, 'pnpm-workspace.yaml');
  return {
    manifest: existsSync(manifestPath) ? readFileSync(manifestPath, 'utf8') : null,
    lockfile: existsSync(lockfilePath) ? readFileSync(lockfilePath, 'utf8') : null,
    workspace: existsSync(workspacePath) ? readFileSync(workspacePath, 'utf8') : null
  };
}

function restoreSnapshot(profileDir: string, snapshot: Snapshot): boolean {
  try {
    if (snapshot.manifest !== null) writeFileAtomicSync(join(profileDir, 'package.json'), snapshot.manifest);
    if (snapshot.lockfile !== null) writeFileAtomicSync(join(profileDir, 'pnpm-lock.yaml'), snapshot.lockfile);
    const workspacePath = join(profileDir, 'pnpm-workspace.yaml');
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

async function alignNodeModulesAfterRollback(profileDir: string): Promise<'aligned' | 'skipped' | 'failed'> {
  const pnpmJs = pnpmCandidates().find(candidate => existsSync(candidate));
  if (!pnpmJs) return 'skipped';
  const result = await spawnCommand(
    process.execPath,
    [
      '--expose-internals',
      pnpmJs,
      'install',
      '--frozen-lockfile',
      '--prefer-offline',
      '--ignore-scripts',
      '--config.update-notifier=false'
    ],
    profileDir,
    createChildEnv(),
    ROLLBACK_TIMEOUT_MS
  );
  return result.ok ? 'aligned' : 'failed';
}

async function rollbackAfterFailure(
  profileDir: string,
  packageName: string,
  previousVersion: string | undefined,
  snapshot: Snapshot,
  forceAlign: boolean
): Promise<'restored' | 'failed'> {
  const restored = restoreSnapshot(profileDir, snapshot);
  if (!restored) return 'failed';
  if (snapshot.lockfile === null) return 'restored';
  // Skip expensive pnpm alignment unless verification failed or node_modules was mutated before failure.
  const versionAfterRestore = readInstalledVersion(profileDir, packageName);
  const drifted = forceAlign || (Boolean(previousVersion) && versionAfterRestore !== previousVersion);
  if (!drifted) return 'restored';
  const alignment = await alignNodeModulesAfterRollback(profileDir);
  return alignment === 'failed' ? 'failed' : 'restored';
}

async function performUpdate(
  config: any,
  profile: { dir: string; profileName: string },
  params: DoUpdateParams & { hostBundleSource?: string },
  refresh: () => Promise<void>
): Promise<DoUpdateResult> {
  const { packageName } = params;
  const { dir: profileDir, profileName } = profile;
  const settings = readSettings(config);

  const origin = resolvePackageOrigin(profileDir, packageName, params.hostBundleSource);
  const currentVersion = readInstalledVersion(profileDir, packageName);
  let registryUsed = resolveRegistryUrl(settings.registry);
  let targetVersion = params.targetVersion;
  let spec = '';

  if (origin.isGithub && origin.github) {
    if (!targetVersion) {
      const remote = await fetchGithubPackageJson(origin.github);
      targetVersion = remote.version;
    }
    const fragmentParts: string[] = [];
    if (origin.github.ref) fragmentParts.push(origin.github.ref);
    if (origin.github.subpath) fragmentParts.push(`path:${origin.github.subpath}`);
    const fragment = fragmentParts.length > 0 ? `#${fragmentParts.join('&')}` : '';
    spec = `github:${origin.github.owner}/${origin.github.repo}${fragment}`;
  } else {
    const remote = targetVersion ? undefined : await fetchNpmLatest(packageName, registryUsed);
    targetVersion = targetVersion || remote!.version;
    spec = `${packageName}@${targetVersion}`;
  }

  if (!targetVersion) {
    return { ok: false, packageName, error: '无法确定目标版本', errorCode: ERROR_CODES.invalidTargetVersion };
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

  if (
    !attempt.ok &&
    !attempt.timedOut &&
    !isSupplyChainPolicyFailure(attempt.output) &&
    settings.fallbackToOfficial &&
    normalizeRegistryUrl(registryUsed) !== OFFICIAL_REGISTRY
  ) {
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
      error: attempt.timedOut ? '更新超时，已中止安装' : attempt.error || '安装失败',
      errorCode: attempt.timedOut ? ERROR_CODES.timeout : ERROR_CODES.installFailed
    };
  }

  const installedVersion = readInstalledVersion(profileDir, packageName);
  const verified = installedVersion !== undefined && compareSemver(installedVersion, targetVersion) >= 0;
  if (!verified) {
    const rollback = await rollbackAfterFailure(profileDir, packageName, currentVersion, snapshot, true);
    return {
      ok: false,
      packageName,
      targetVersion,
      source: origin.declaredSpec,
      rollback,
      error: `安装后校验未通过：期望 ${targetVersion}，实际 ${installedVersion || '未知'}`,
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
    } catch {}
  }

  return {
    ok: true,
    packageName,
    targetVersion: installedVersion,
    source: origin.declaredSpec,
    rollback: 'not-needed'
  };
}

// --- HTTP helpers ---------------------------------------------------------------------

function jsonResponse(data: unknown, status = 200): Response {
  return Response.json(data, { status, headers: { 'cache-control': 'no-store' } });
}

function errorResponse(payload: Record<string, any>, errorCode: ErrorCode, error: string, status = 200): Response {
  return jsonResponse({ ...payload, ok: false, error, errorCode }, status);
}

function verifyUpdaterRequest(req: Request): Response | null {
  const headerVal = req.headers.get(UPDATER_REQUEST_HEADER);
  const contentType = (req.headers.get('content-type') || '').toLowerCase();
  if (headerVal !== '1' || !contentType.includes('application/json')) {
    return errorResponse({}, ERROR_CODES.forbidden, '请求安全校验未通过', 403);
  }
  return null;
}

async function parseJsonBody(req: Request): Promise<Record<string, any>> {
  try {
    const body = await req.json();
    return body && typeof body === 'object' ? (body as Record<string, any>) : {};
  } catch {
    return {};
  }
}

// --- Plugin entry point ---------------------------------------------------------------

export function apply(ctx: any, config?: any) {
  let disposed = false;
  ctx.effect?.(() => () => {
    disposed = true;
  }, 'dsh-plugins-update: lifecycle cleanup');

  const refreshAfterInstall = async () => {
    let reconciled = false;
    try {
      const hmr = getService(ctx, ['hmr']);
      if (hmr?.runExclusive && typeof hmr.reconcileProfile === 'function') {
        await hmr.runExclusive(() => hmr.reconcileProfile([]));
        reconciled = true;
      }
    } catch {}
    if (!reconciled) {
      try {
        const packages = getService(ctx, ['pluginPackages']);
        if (packages?.refresh) await packages.refresh();
      } catch {}
    }
    try {
      ctx.emit?.('plugin-manager/changed', { reason: 'install' });
      const root = ctx.root;
      if (root && root !== ctx && typeof root.emit === 'function') {
        root.emit('plugin-manager/changed', { reason: 'install' });
      }
    } catch {}
  };

  const runningProfiles = new Set<string>();
  let inFlightCheckAll: Promise<Record<string, string>> | null = null;
  ctx.on?.('plugin-manager/changed', () => {
    inFlightCheckAll = null;
  });

  // Register HTTP routes (decoupled from top-level inject for host upgrade resilience).
  let routesRegistered = false;
  const registerRoutes = (conn: any, scopeCtx: any = ctx) => {
    if (routesRegistered || disposed) return;
    const registerFetch = conn?.fetch?.register?.bind(conn.fetch);
    if (typeof registerFetch !== 'function') return;
    routesRegistered = true;
    scopeCtx.effect?.(() => () => {
      routesRegistered = false;
    }, 'dsh-plugins-update: routes registration state');

    // 1. Check for a newer version of a single package.
    scopeCtx.effect(
      () =>
        registerFetch({
          path: CHECK_PATH,
          methods: ['POST'],
          requestBody: 'buffered',
          fetch: async (req: Request) => {
            const rejected = verifyUpdaterRequest(req);
            if (rejected) return rejected;

            let packageName = '';
            try {
              const body = await parseJsonBody(req);
              packageName = readPackageName(body?.packageName) ?? '';
              if (!packageName) {
                return errorResponse(
                  { packageName: '', hasUpdate: false },
                  ERROR_CODES.invalidPackageName,
                  'packageName 必须是合法的 npm 包名',
                  400
                );
              }
              const bundle = await readBundleInfo(ctx, packageName);
              const blocked = bundleGuardError(packageName, bundle);
              if (blocked) return errorResponse({ packageName, hasUpdate: false }, blocked.errorCode, blocked.error);
              const { dir } = resolveProfileDir(packageName);
              const currentVersion = readInstalledVersion(dir, packageName) || body?.currentVersion || '0.0.0';
              const settings = readSettings(config);
              const { info, origin, registry } = await resolveRemotePackage(
                packageName,
                dir,
                settings,
                bundle?.source
              );
              const result: CheckUpdateResult = {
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
            } catch (error: any) {
              const errorCode = error instanceof RemoteError ? error.errorCode : ERROR_CODES.unknown;
              return errorResponse(
                { packageName, hasUpdate: false },
                errorCode,
                redactSecrets(error?.message || '检查更新失败')
              );
            }
          }
        }),
      'dsh-plugins-update: check route'
    );

    // 1b. Batch check all installed third-party packages on startup (skipping already-known unapplied updates).
    scopeCtx.effect(
      () =>
        registerFetch({
          path: CHECK_ALL_PATH,
          methods: ['POST'],
          requestBody: 'buffered',
          fetch: async (req: Request) => {
            const rejected = verifyUpdaterRequest(req);
            if (rejected) return rejected;

            try {
              const body = await parseJsonBody(req);
              const force = body?.force === true;
              const reconcile = body?.reconcile === true;
              const rawKnown: Record<string, unknown> =
                body?.knownUpdates && typeof body.knownUpdates === 'object' ? body.knownUpdates : {};

              const runBatch = async (): Promise<Record<string, string>> => {
                const installed = await listInstalledThirdPartyPackages(ctx);
                const settings = readSettings(config);
                const updatable: Record<string, string> = {};
                const toProbe: InstalledThirdPartyPackage[] = [];

                for (const item of installed) {
                  const knownVer = !force ? readTargetVersion(rawKnown[item.packageName]) : undefined;
                  if (typeof knownVer === 'string' && compareSemver(knownVer, item.currentVersion) > 0) {
                    // Already known to have an unapplied update; skip remote probe.
                    updatable[item.packageName] = knownVer;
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
                        settings,
                        current.source
                      );
                      if (compareSemver(info.version, current.currentVersion) > 0) {
                        updatable[current.packageName] = info.version;
                      }
                    } catch {
                      // Ignore single-package network errors during background startup probe.
                    }
                  }
                });

                await Promise.all(workers);
                return updatable;
              };

              let task: Promise<Record<string, string>>;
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
              const result: CheckAllResult = {
                ok: true,
                updatable,
                registry: safeRegistryUrl(resolveRegistryUrl(settings.registry)),
                alwaysShowDetailButton: settings.alwaysShowDetailButton
              };
              return jsonResponse(result);
            } catch (error: any) {
              const errorCode = error instanceof RemoteError ? error.errorCode : ERROR_CODES.unknown;
              return errorResponse(
                { updatable: {} },
                errorCode,
                redactSecrets(error?.message || '批量检查更新失败')
              );
            }
          }
        }),
      'dsh-plugins-update: check-all route'
    );

    // 2. Run one synchronous update. No progress job and no polling.
    scopeCtx.effect(
      () =>
        registerFetch({
          path: UPDATE_PATH,
          methods: ['POST'],
          requestBody: 'buffered',
          fetch: async (req: Request) => {
            const rejected = verifyUpdaterRequest(req);
            if (rejected) return rejected;

            let packageName = '';
            try {
              const body = await parseJsonBody(req);
              packageName = readPackageName(body?.packageName) ?? '';
              if (!packageName) {
                return errorResponse({ packageName: '' }, ERROR_CODES.invalidPackageName, 'packageName 必须是合法的 npm 包名', 400);
              }
              const targetVersion = readTargetVersion(body?.targetVersion);
              if (targetVersion === null) {
                return errorResponse({ packageName }, ERROR_CODES.invalidTargetVersion, 'targetVersion 必须是合法的语义化版本', 400);
              }
              const bundle = await readBundleInfo(ctx, packageName);
              const blocked = bundleGuardError(packageName, bundle);
              if (blocked) return errorResponse({ packageName }, blocked.errorCode, blocked.error);

              const profile = resolveProfileDir(packageName);
              if (!existsSync(join(profile.dir, 'package.json'))) {
                return errorResponse({ packageName }, ERROR_CODES.profileNotFound, '找不到可用的 DSH profile 目录');
              }
              if (runningProfiles.has(profile.dir)) {
                return errorResponse({ packageName }, ERROR_CODES.installInProgress, '另一个插件正在更新，请稍后再试');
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
            } catch (error: any) {
              return errorResponse(
                { packageName },
                error instanceof RemoteError ? error.errorCode : ERROR_CODES.unknown,
                redactSecrets(error?.message || '更新失败')
              );
            }
          }
        }),
      'dsh-plugins-update: update route'
    );
  };

  const immediateConn = getService(ctx, ['connection']);
  if (immediateConn) {
    registerRoutes(immediateConn, ctx);
  } else if (typeof ctx.inject === 'function') {
    ctx.inject(['connection'], (connCtx: any) => {
      registerRoutes(connCtx?.get?.('connection') ?? connCtx?.connection, connCtx);
    });
  }
}
