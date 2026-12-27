import { lookup } from 'node:dns/promises';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import {
  ERROR_CODES,
  isDisallowedHost,
  isOfficialPackageName,
  normalizeRegistryUrl,
  parseSemver,
  type ConfiguredRegistry,
  type ErrorCode,
  type PluginSettings
} from './types.js';

export const PACKAGE_NAME_PATTERN = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;
export const PROFILE_NAME_PATTERN = /^[a-zA-Z0-9._-]+$/;

export class RemoteError extends Error {
  errorCode: ErrorCode;
  constructor(errorCode: ErrorCode, message: string) {
    super(message);
    this.errorCode = errorCode;
  }
}

export function readPackageName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const packageName = value.trim();
  if (!packageName || packageName.length > 214 || !PACKAGE_NAME_PATTERN.test(packageName)) return undefined;
  return packageName;
}

export function readTargetVersion(value: unknown): string | undefined | null {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  // Accept optional 'v' prefix on exact semver strings, but reject range operators ('^', '~', etc.).
  const version = trimmed.replace(/^v/i, '');
  if (!version || /^[v^~]/.test(version)) return null;
  return parseSemver(version) ? version : null;
}

export function writeFileAtomicSync(filePath: string, content: string): void {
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

export function redactSecrets(input: string): string {
  return String(input || '')
    .replace(/\/\/[^/@\s]+:[^/@\s]+@/g, '//***:***@')
    .replace(/(token|password|secret|authorization)=([^&\s]+)/gi, '$1=***');
}

export function safeRegistryUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const parsed = new URL(url);
    parsed.username = '';
    parsed.password = '';
    return parsed.href;
  } catch {
    return undefined;
  }
}

export function assertSafeRemoteUrl(rawUrl: string, options?: { blockPrivateNetworks?: boolean }): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new RemoteError(ERROR_CODES.unsafeRegistry, '更新源 URL 格式不合法');
  }
  if (parsed.protocol !== 'https:') {
    throw new RemoteError(ERROR_CODES.unsafeRegistry, '仅支持 HTTPS 更新源地址');
  }
  if (parsed.username || parsed.password) {
    throw new RemoteError(ERROR_CODES.unsafeRegistry, '更新源地址不允许包含内嵌账号凭据');
  }
  if (isDisallowedHost(parsed.hostname, options?.blockPrivateNetworks ?? false)) {
    throw new RemoteError(ERROR_CODES.unsafeRegistry, '更新源主机地址被安全策略拒绝');
  }
  return parsed;
}

export async function assertResolvedAddressSafe(
  hostname: string,
  options?: {
    blockPrivateNetworks?: boolean;
    lookupFn?: (host: string) => Promise<Array<{ address: string }>>;
  }
): Promise<void> {
  const bare = String(hostname || '').replace(/^\[|\]$/g, '').trim();
  if (!bare) {
    throw new RemoteError(ERROR_CODES.unsafeRegistry, '更新源主机地址不合法');
  }
  if (isIP(bare) !== 0) {
    if (isDisallowedHost(bare, options?.blockPrivateNetworks ?? false)) {
      throw new RemoteError(ERROR_CODES.unsafeRegistry, '更新源主机地址被安全策略拒绝');
    }
    return;
  }

  let records: Array<{ address: string }>;
  try {
    records = options?.lookupFn
      ? await options.lookupFn(bare)
      : await lookup(bare, { all: true, verbatim: true });
  } catch {
    // Allow proxied/offline environments where local DNS fails; fetch() itself enforces transport errors.
    return;
  }

  for (const record of records) {
    if (record?.address && isDisallowedHost(record.address, options?.blockPrivateNetworks ?? false)) {
      throw new RemoteError(ERROR_CODES.unsafeRegistry, '更新源域名解析到了受限制的本机或元数据地址');
    }
  }
}

export interface BundleInfo {
  name?: string;
  official?: boolean;
  installed?: boolean;
  availability?: string;
  source?: string;
  removable?: boolean;
  update?: 'registry' | 'git';
  readOnlyReason?: string;
  version?: string;
}

export interface ProfilePackageManager {
  command: string;
  args: readonly string[];
  env: Readonly<Record<string, string>>;
}

export interface ProfileDescriptor {
  dir: string;
  profileName: string;
  packageManager?: ProfilePackageManager;
  isolated: boolean;
}

export function profileCandidates(): ProfileDescriptor[] {
  const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh');
  const profilesDir = join(dshHome, 'profiles');
  const rawPreferred = (process.env.DSH_PROFILE || '').trim();
  if (rawPreferred && PROFILE_NAME_PATTERN.test(rawPreferred)) {
    return [{ dir: join(profilesDir, rawPreferred), profileName: rawPreferred, isolated: true }];
  }
  const names = ['desktop', 'default', 'web'];
  const candidates = names
    .map(profileName => ({ dir: join(profilesDir, profileName), profileName, isolated: false }))
    .filter(candidate => existsSync(join(candidate.dir, 'package.json')));
  if (candidates.length === 0) {
    candidates.push({ dir: join(profilesDir, 'desktop'), profileName: 'desktop', isolated: false });
  }
  return candidates;
}

export function readProfileContextService(ctx: any): ProfileDescriptor | undefined {
  let raw: any;
  try {
    raw = ctx?.get?.('profileContext');
  } catch {
    return undefined;
  }
  if (!raw || typeof raw !== 'object' || typeof raw.dir !== 'string' || !raw.dir.trim()) {
    return undefined;
  }
  const rawName = typeof raw.name === 'string' ? raw.name.trim() : '';
  const profileName = rawName && PROFILE_NAME_PATTERN.test(rawName) ? rawName : 'desktop';
  const pm =
    raw.packageManager &&
    typeof raw.packageManager.command === 'string' &&
    Array.isArray(raw.packageManager.args)
      ? {
          command: raw.packageManager.command,
          args: raw.packageManager.args.map((arg: unknown) => String(arg)),
          env:
            raw.packageManager.env && typeof raw.packageManager.env === 'object'
              ? Object.fromEntries(
                  Object.entries(raw.packageManager.env).filter(
                    (entry): entry is [string, string] => typeof entry[1] === 'string'
                  )
                )
              : {}
        }
      : undefined;
  return {
    dir: raw.dir,
    profileName,
    packageManager: pm,
    isolated: true
  };
}

export function resolveActiveProfiles(ctx: any): ProfileDescriptor[] {
  const fromHost = readProfileContextService(ctx);
  if (fromHost) return [fromHost];
  return profileCandidates();
}

export function readProfileDependencies(profileDir: string): Record<string, string> {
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

export function resolveActiveProfile(ctx: any, packageName?: string): ProfileDescriptor {
  const profiles = resolveActiveProfiles(ctx);
  if (profiles.length === 1 || profiles[0]?.isolated) {
    return profiles[0];
  }
  if (packageName) {
    const owner = profiles.find(candidate =>
      Object.prototype.hasOwnProperty.call(readProfileDependencies(candidate.dir), packageName)
    );
    if (owner) return owner;
  }
  return profiles.find(candidate => candidate.profileName === 'desktop') ?? profiles[0];
}

export function readInstalledVersion(profileDir: string, packageName: string): string | undefined {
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

function isPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: any) {
    return error?.code !== 'ESRCH';
  }
}

/**
 * Detect whether DSH native PluginManager or a CLI process currently holds the profile writer lock.
 * Because dsh-plugins-update never creates package.json.lock itself during update orchestration,
 * even pid === process.pid indicates an in-process native PluginManager operation is active.
 */
export function isProfileWriteLocked(profileDir: string): boolean {
  const lockPath = join(profileDir, 'package.json.lock');
  if (existsSync(lockPath)) {
    try {
      const record = readFileSync(lockPath, 'utf8');
      const match = record.match(/^(\d+)\r?\n?$/);
      if (!match) return true;
      const pid = Number(match[1]);
      if (pid === process.pid || isPidAlive(pid)) return true;
    } catch (error: any) {
      if (error?.code !== 'ENOENT') return true;
    }
  }

  const runRecordPath = join(profileDir, '.plugin-manager', 'run.json');
  if (existsSync(runRecordPath)) {
    try {
      const data = JSON.parse(readFileSync(runRecordPath, 'utf8'));
      const pid = Number(data?.pid);
      if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid || isPidAlive(pid)) {
        return true;
      }
    } catch (error: any) {
      if (error?.code !== 'ENOENT') return true;
    }
  }

  return false;
}

export function isLockContentionFailure(output: string, profileDir: string): boolean {
  if (isProfileWriteLocked(profileDir)) return true;
  return /FILE_LOCK_TIMEOUT|timed out waiting for the writer lock|package operation.*still running|delete it once no earlier package operation/i.test(
    output || ''
  );
}

export function bundleGuardError(
  packageName: string,
  bundle: BundleInfo | undefined,
  options: { declaredInProfile: boolean; diskVersion?: string }
): { error: string; errorCode: ErrorCode } | undefined {
  if (bundle?.official === true || isOfficialPackageName(packageName)) {
    return {
      error: '官方插件由 DSH 自带的更新入口管理，请使用插件页右上角的「更新」按钮',
      errorCode: ERROR_CODES.officialPlugin
    };
  }
  if (bundle?.availability !== undefined && bundle.availability !== 'profile') {
    return { error: '该插件未安装到当前 profile，无法更新', errorCode: ERROR_CODES.notInstalled };
  }
  const hostInstalled = bundle?.installed === true;
  if ((!options.declaredInProfile && !hostInstalled) || !options.diskVersion) {
    return { error: '该插件未安装到当前 profile，无法更新', errorCode: ERROR_CODES.notInstalled };
  }
  return undefined;
}

export interface GithubOrigin {
  owner: string;
  repo: string;
  ref?: string;
  subpath?: string;
}

export function parseGithubSource(value?: string): GithubOrigin | null {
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

export interface PackageOrigin {
  isGithub: boolean;
  github?: GithubOrigin;
  declaredSpec?: string;
}

/** Resolve package origin strictly from authoritative local profile manifest or host bundle metadata. */
export function resolvePackageOrigin(profileDir: string, packageName: string, hostBundleSource?: string): PackageOrigin {
  const spec = readProfileDependencies(profileDir)[packageName];
  const fromManifest = parseGithubSource(spec);
  if (fromManifest) return { isGithub: true, github: fromManifest, declaredSpec: spec };
  if (!spec && hostBundleSource) {
    const fromHost = parseGithubSource(hostBundleSource);
    if (fromHost) return { isGithub: true, github: fromHost, declaredSpec: hostBundleSource };
  }
  return { isGithub: false, declaredSpec: spec || hostBundleSource };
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

/** Add or replace a single-package version exemption (<packageName>@<targetVersion>) without accumulating stale versions. */
export function applyMinimumReleaseAgeExemptionYaml(
  existingContent: string | null,
  packageName: string,
  targetVersion: string
): string {
  const eol = existingContent?.includes('\r\n') ? '\r\n' : '\n';
  const nextEntry = `${packageName}@${targetVersion}`;
  const newScalar = formatWorkspaceExcludeScalar(nextEntry);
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
      if (m.exactAll || (m.versions?.length === 1 && m.versions[0] === targetVersion)) {
        return existingContent;
      }
      nextItems.push(nextEntry);
    }
    if (!matched) nextItems.push(nextEntry);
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

  const matchingItems = listItems.filter(item => matchWorkspaceExcludeEntry(item.entry, packageName) !== null);
  if (matchingItems.length > 0) {
    const first = matchingItems[0];
    const firstMatch = matchWorkspaceExcludeEntry(first.entry, packageName)!;
    if (
      matchingItems.length === 1 &&
      (firstMatch.exactAll || (firstMatch.versions?.length === 1 && firstMatch.versions[0] === targetVersion))
    ) {
      return existingContent;
    }
    if (matchingItems.some(item => matchWorkspaceExcludeEntry(item.entry, packageName)?.exactAll)) {
      return existingContent;
    }
    lines[first.index] = `${first.indent}- ${newScalar}`;
    for (let i = matchingItems.length - 1; i >= 1; i--) {
      lines.splice(matchingItems[i].index, 1);
    }
    return lines.join(eol);
  }

  const indent = listItems[0]?.indent || '  ';
  lines.splice(blockEndIdx + 1, 0, `${indent}- ${newScalar}`);
  return lines.join(eol);
}

export interface Snapshot {
  manifest: string | null;
  lockfile: string | null;
  workspace: string | null;
}

export function captureSnapshot(profileDir: string): Snapshot {
  const manifestPath = join(profileDir, 'package.json');
  const lockfilePath = join(profileDir, 'pnpm-lock.yaml');
  const workspacePath = join(profileDir, 'pnpm-workspace.yaml');
  return {
    manifest: existsSync(manifestPath) ? readFileSync(manifestPath, 'utf8') : null,
    lockfile: existsSync(lockfilePath) ? readFileSync(lockfilePath, 'utf8') : null,
    workspace: existsSync(workspacePath) ? readFileSync(workspacePath, 'utf8') : null
  };
}

export function restoreSnapshot(profileDir: string, snapshot: Snapshot): boolean {
  if (isProfileWriteLocked(profileDir)) {
    return false;
  }
  try {
    if (snapshot.manifest !== null) {
      writeFileAtomicSync(join(profileDir, 'package.json'), snapshot.manifest);
    }
    const lockfilePath = join(profileDir, 'pnpm-lock.yaml');
    if (snapshot.lockfile !== null) {
      writeFileAtomicSync(lockfilePath, snapshot.lockfile);
    } else if (existsSync(lockfilePath)) {
      rmSync(lockfilePath, { force: true });
    }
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

export async function rollbackAfterFailure(
  profileDir: string,
  packageName: string,
  previousVersion: string | undefined,
  snapshot: Snapshot,
  forceAlign: boolean,
  alignFn: (dir: string) => Promise<'aligned' | 'skipped' | 'failed'>
): Promise<'restored' | 'failed'> {
  if (isProfileWriteLocked(profileDir)) return 'failed';
  const restored = restoreSnapshot(profileDir, snapshot);
  if (!restored) return 'failed';

  const versionAfterRestore = readInstalledVersion(profileDir, packageName);
  const drifted = forceAlign || (Boolean(previousVersion) && versionAfterRestore !== previousVersion);

  if (snapshot.lockfile === null) {
    // Without an original lockfile we cannot safely replay frozen node_modules alignment; only report restored if disk matches.
    return drifted ? 'failed' : 'restored';
  }

  if (!drifted) return 'restored';

  const alignment = await alignFn(profileDir);
  if (alignment !== 'aligned') return 'failed';

  if (previousVersion) {
    const finalVersion = readInstalledVersion(profileDir, packageName);
    if (finalVersion !== previousVersion) return 'failed';
  }
  return 'restored';
}

export function shouldFallbackToOfficial(settings: PluginSettings, registryTarget: ConfiguredRegistry): boolean {
  if (!settings.fallbackToOfficial || !registryTarget.valid) return false;
  if (registryTarget.kind === 'official') return false;
  if (registryTarget.kind === 'mirror') return true;
  const entry = settings.customRegistries.find(item => normalizeRegistryUrl(item.url) === registryTarget.url);
  return entry?.allowPublicFallback === true;
}
