import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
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
  isDisallowedHost,
  isOfficialPackageName,
  normalizeRegistryUrl,
  parseSemver,
  resolveConfiguredRegistry,
  type CheckAllMode,
  type CheckAllResult,
  type CheckUpdateResult,
  type ConfiguredRegistry,
  type CustomRegistry,
  type DoUpdateParams,
  type DoUpdateResult,
  type ErrorCode,
  type PluginSettings
} from './types.js';
import {
  PROFILE_NAME_PATTERN,
  RemoteError,
  assertResolvedAddressSafe,
  assertSafeRemoteUrl,
  applyMinimumReleaseAgeExemptionYaml,
  bundleGuardError,
  captureSnapshot,
  isLockContentionFailure,
  isProfileWriteLocked,
  parseGithubSource,
  readInstalledVersion,
  readPackageName,
  readProfileDependencies,
  readTargetVersion,
  redactSecrets,
  resolveActiveProfile,
  resolveActiveProfiles,
  resolvePackageOrigin,
  rollbackAfterFailure,
  safeRegistryUrl,
  shouldFallbackToOfficial,
  writeFileAtomicSync,
  type BundleInfo,
  type GithubOrigin,
  type ProfileDescriptor
} from './internal.js';

export const name = PLUGIN_NAME;
// Keep inject empty so delayed or renamed host services never stall startup.
export const inject: string[] = [];

const INSTALL_TIMEOUT_MS = 180_000;
const ROLLBACK_TIMEOUT_MS = 60_000;
const CHECK_TIMEOUT_MS = 12_000;
const PROBE_CACHE_TTL_MS = 5 * 60_000;
const MAX_REDIRECTS = 5;
const MAX_JSON_BYTES = 4 * 1024 * 1024;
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
  'DSH_DESKTOP_NODE_EXECUTABLE',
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

const ALLOWED_PM_ENV_KEYS = new Set<string>([
  'PATH',
  'Path',
  'ELECTRON_RUN_AS_NODE',
  'DSH_DESKTOP_NODE_EXECUTABLE',
  'PNPM_HOME',
  'PNPM_STORE_DIR'
]);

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
            url: Schema.string().default(''),
            allowPublicFallback: Schema.boolean().default(false)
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
          url: normalizeRegistryUrl(typeof item?.url === 'string' ? item.url : '') ?? '',
          ...(item?.allowPublicFallback === true ? { allowPublicFallback: true } : {})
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

function resolveConfiguredTarget(settings: PluginSettings): ConfiguredRegistry {
  const target = resolveConfiguredRegistry(settings.registry);
  if (!target.valid) {
    throw new RemoteError(
      ERROR_CODES.unsafeRegistry,
      '更新源 URL 不符合安全策略（仅支持无凭据 HTTPS 且禁止本机/元数据地址）'
    );
  }
  return target;
}

function logWarning(ctx: any, message: string): void {
  const safe = redactSecrets(message);
  try {
    const logger = typeof ctx?.logger === 'function' ? ctx.logger(PLUGIN_NAME) : ctx?.logger;
    if (typeof logger?.warn === 'function') {
      logger.warn(safe);
      return;
    }
  } catch {}
  try {
    console.warn(`[${PLUGIN_NAME}] ${safe}`);
  } catch {}
}

function getService(ctx: any, names: string[]): any {
  for (const service of names) {
    try {
      const direct = ctx?.get?.(service);
      if (direct !== undefined) return direct;
    } catch {}
  }
  return undefined;
}

async function readAllBundles(ctx: any): Promise<BundleInfo[]> {
  for (const service of ['pluginManager', 'plugin-manager']) {
    try {
      const manager = ctx?.get?.(service);
      if (typeof manager?.listBundles !== 'function') continue;
      const bundles = await manager.listBundles();
      if (Array.isArray(bundles)) return bundles as BundleInfo[];
    } catch {}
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

  const profiles = resolveActiveProfiles(ctx).map(candidate => ({
    ...candidate,
    deps: readProfileDependencies(candidate.dir)
  }));
  const isolatedSingleProfile = profiles.length === 1 && profiles[0].isolated;
  const primaryProfile = profiles.find(p => p.profileName === 'desktop') ?? profiles[0];
  const manifestDepsByPackage = new Map<string, string>();
  for (const candidate of profiles) {
    for (const [depName, spec] of Object.entries(candidate.deps)) {
      if (!manifestDepsByPackage.has(depName) && typeof spec === 'string') {
        manifestDepsByPackage.set(depName, spec);
      }
    }
  }

  const candidateNames = isolatedSingleProfile
    ? new Set<string>([...manifestDepsByPackage.keys()])
    : new Set<string>([...manifestDepsByPackage.keys(), ...bundleMap.keys()]);

  const result: InstalledThirdPartyPackage[] = [];
  for (const rawName of candidateNames) {
    const packageName = readPackageName(rawName);
    if (!packageName || isOfficialPackageName(packageName)) continue;
    const bundle = bundleMap.get(packageName);
    if (bundle?.official === true) continue;
    if (bundle?.availability !== undefined && bundle.availability !== 'profile') continue;

    const declaredSpec = manifestDepsByPackage.get(packageName);
    if (!declaredSpec && bundle?.installed !== true) continue;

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

// --- network --------------------------------------------------------------------------

function encodePackageName(packageName: string): string {
  return encodeURIComponent(packageName).replace(/^%40/i, '@');
}

async function readResponseJsonBounded(response: Response): Promise<any> {
  const rawLength = response.headers.get('content-length');
  if (rawLength !== null) {
    const declaredLength = Number(rawLength);
    if (Number.isFinite(declaredLength) && declaredLength > MAX_JSON_BYTES) {
      try {
        await response.body?.cancel?.();
      } catch {}
      throw new RemoteError(ERROR_CODES.offline, '更新源响应体体积超出限制');
    }
  }

  const body = response.body;
  if (body && typeof body.getReader === 'function') {
    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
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
          } catch {}
          throw new RemoteError(ERROR_CODES.offline, '更新源响应体体积超出限制');
        }
        chunks.push(value);
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {}
    }
    const merged = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const text = new TextDecoder('utf-8').decode(merged);
    return JSON.parse(text);
  }

  const buf = await response.arrayBuffer();
  if (buf.byteLength > MAX_JSON_BYTES) {
    throw new RemoteError(ERROR_CODES.offline, '更新源响应体体积超出限制');
  }
  return JSON.parse(new TextDecoder('utf-8').decode(buf));
}

async function fetchJson(
  url: string,
  timeoutMs = CHECK_TIMEOUT_MS,
  externalSignal?: AbortSignal,
  accept = 'application/json',
  options?: { blockPrivateNetworks?: boolean }
): Promise<any> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const signal = externalSignal ? AbortSignal.any([controller.signal, externalSignal]) : controller.signal;
  try {
    let currentUrl = url;
    const initialHost = (() => {
      try {
        return new URL(url).hostname;
      } catch {
        return '';
      }
    })();
    const startedPublic = !isDisallowedHost(initialHost, true);

    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const enforcePrivateBlock = Boolean(options?.blockPrivateNetworks) || (hop > 0 && startedPublic);
      const parsed = assertSafeRemoteUrl(currentUrl, { blockPrivateNetworks: enforcePrivateBlock });
      await assertResolvedAddressSafe(parsed.hostname, { blockPrivateNetworks: enforcePrivateBlock });

      const response = await fetch(parsed.href, {
        headers: {
          accept,
          'user-agent': PLUGIN_NAME
        },
        signal,
        redirect: 'manual'
      });

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location');
        try {
          await response.body?.cancel?.();
        } catch {}
        if (!location || hop === MAX_REDIRECTS) {
          throw new RemoteError(ERROR_CODES.offline, `HTTP ${response.status} 重定向次数过多或缺少目标`);
        }
        currentUrl = new URL(location, parsed.href).href;
        continue;
      }

      if (!response.ok) {
        try {
          await response.body?.cancel?.();
        } catch {}
        throw new RemoteError(ERROR_CODES.offline, `HTTP ${response.status}`);
      }
      return await readResponseJsonBounded(response);
    }

    throw new RemoteError(ERROR_CODES.offline, '重定向次数过多');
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

function parseStrictRemoteVersion(raw: unknown, invalidMsg: string): string {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new RemoteError(ERROR_CODES.offline, invalidMsg);
  }
  const clean = raw.trim().replace(/^v/i, '');
  if (!parseSemver(clean)) {
    throw new RemoteError(ERROR_CODES.invalidTargetVersion, `远端返回了非法版本号: ${redactSecrets(raw.trim())}`);
  }
  return clean;
}

async function fetchNpmLatest(packageName: string, registry: string): Promise<RemotePackageInfo> {
  const data = await fetchJson(
    `${registry}${encodePackageName(packageName)}`,
    CHECK_TIMEOUT_MS,
    undefined,
    'application/vnd.npm.install-v1+json, application/json;q=0.9'
  );
  const version = parseStrictRemoteVersion(data?.['dist-tags']?.latest, '更新源未返回最新版本号');
  return {
    version,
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
    const data = await fetchJson(url, CHECK_TIMEOUT_MS, controller.signal, 'application/json', {
      blockPrivateNetworks: true
    });
    const version = parseStrictRemoteVersion(data?.version, 'GitHub 仓库 package.json 缺少版本号');
    return {
      version,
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
  registryTarget: ConfiguredRegistry,
  hostBundleSource?: string
): Promise<{ info: RemotePackageInfo; origin: ReturnType<typeof resolvePackageOrigin>; registry: string }> {
  const origin = resolvePackageOrigin(profileDir, packageName, hostBundleSource);
  if (origin.isGithub && origin.github) {
    const info = await fetchGithubPackageJson(origin.github);
    return { info, origin, registry: registryTarget.url };
  }
  const info = await fetchNpmLatest(packageName, registryTarget.url);
  return { info, origin, registry: registryTarget.url };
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

function isStandardNamedProfileDir(profile: ProfileDescriptor): boolean {
  const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh');
  return resolve(profile.dir) === resolve(join(dshHome, 'profiles', profile.profileName));
}

function createChildEnv(registry?: string, pmEnv?: Readonly<Record<string, string>>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ELECTRON_RUN_AS_NODE: '1',
    GIT_TERMINAL_PROMPT: '0',
    DSH_DESKTOP_NODE_EXECUTABLE: process.env.DSH_DESKTOP_NODE_EXECUTABLE || process.execPath,
    npm_config_update_notifier: 'false',
    pnpm_config_update_notifier: 'false',
    npm_config_fund: 'false',
    npm_config_audit: 'false'
  };
  for (const key of ALLOWED_CHILD_ENV_KEYS) {
    const val = process.env[key];
    if (typeof val === 'string') env[key] = val;
  }
  if (pmEnv) {
    for (const [k, v] of Object.entries(pmEnv)) {
      if (ALLOWED_PM_ENV_KEYS.has(k) && typeof v === 'string') {
        env[k] = v;
      }
    }
  }
  if (registry) env.npm_config_registry = registry;
  return env;
}

function writeTargetedReleaseAgeExemption(profileDir: string, packageName: string, targetVersion: string): void {
  if (isProfileWriteLocked(profileDir)) {
    throw new RemoteError(ERROR_CODES.installInProgress, 'profile 正被其他操作锁定，跳过写入豁免配置');
  }
  const workspacePath = join(profileDir, 'pnpm-workspace.yaml');
  const existing = existsSync(workspacePath) ? readFileSync(workspacePath, 'utf8') : null;
  const next = applyMinimumReleaseAgeExemptionYaml(existing, packageName, targetVersion);
  if (next !== existing) {
    writeFileAtomicSync(workspacePath, next);
  }
}

function buildInstallCommand(
  profile: ProfileDescriptor,
  spec: string,
  registry: string
): { command: string; args: string[]; env: NodeJS.ProcessEnv } | { error: string } {
  if (!PROFILE_NAME_PATTERN.test(profile.profileName)) {
    return { error: 'profile 名称不合法' };
  }
  if (!spec || spec.startsWith('-') || /\s/.test(spec)) {
    return { error: '安装规格不合法' };
  }
  const env = createChildEnv(registry, profile.packageManager?.env);
  const extraArgs = ['--config.update-notifier=false'];

  const cliJs = desktopCliCandidates().find(candidate => existsSync(candidate));
  if (cliJs && isStandardNamedProfileDir(profile)) {
    return {
      command: process.execPath,
      args: ['--expose-internals', cliJs, 'plugin', '--profile', profile.profileName, 'add', spec, `--registry=${registry}`, ...extraArgs],
      env
    };
  }
  if (profile.packageManager?.command) {
    return {
      command: profile.packageManager.command,
      args: [...profile.packageManager.args, 'add', spec, '--ignore-scripts', `--registry=${registry}`, ...extraArgs],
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
  return {
    command: 'pnpm',
    args: ['add', spec, '--ignore-scripts', `--registry=${registry}`, ...extraArgs],
    env
  };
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

function spawnInstall(profile: ProfileDescriptor, spec: string, registry: string): Promise<InstallAttempt> {
  const plan = buildInstallCommand(profile, spec, registry);
  if ('error' in plan) return Promise.resolve({ ok: false, output: '', error: plan.error, timedOut: false });
  return spawnCommand(plan.command, plan.args, profile.dir, plan.env, INSTALL_TIMEOUT_MS);
}

function isSupplyChainPolicyFailure(output: string): boolean {
  return /ERR_PNPM_NO_MATURE_MATCHING_VERSION|ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION|minimumReleaseAge/i.test(
    output || ''
  );
}

async function installWithPolicyFallback(
  profile: ProfileDescriptor,
  packageName: string,
  targetVersion: string,
  isGithub: boolean,
  spec: string,
  registry: string
): Promise<InstallAttempt> {
  const attempt = await spawnInstall(profile, spec, registry);
  if (
    !attempt.ok &&
    !attempt.timedOut &&
    !isGithub &&
    !isLockContentionFailure(attempt.output, profile.dir) &&
    isSupplyChainPolicyFailure(attempt.output)
  ) {
    try {
      writeTargetedReleaseAgeExemption(profile.dir, packageName, targetVersion);
    } catch (error: any) {
      return {
        ok: false,
        output: attempt.output,
        error: redactSecrets(error?.message || '写入豁免配置失败'),
        timedOut: false
      };
    }
    return spawnInstall(profile, spec, registry);
  }
  return attempt;
}

async function alignNodeModulesAfterRollback(profile: ProfileDescriptor): Promise<'aligned' | 'skipped' | 'failed'> {
  const env = createChildEnv(undefined, profile.packageManager?.env);
  const args = ['install', '--frozen-lockfile', '--prefer-offline', '--ignore-scripts', '--config.update-notifier=false'];

  if (profile.packageManager?.command) {
    const result = await spawnCommand(
      profile.packageManager.command,
      [...profile.packageManager.args, ...args],
      profile.dir,
      env,
      ROLLBACK_TIMEOUT_MS
    );
    return result.ok ? 'aligned' : 'failed';
  }
  const pnpmJs = pnpmCandidates().find(candidate => existsSync(candidate));
  if (!pnpmJs) return 'skipped';
  const result = await spawnCommand(
    process.execPath,
    ['--expose-internals', pnpmJs, ...args],
    profile.dir,
    env,
    ROLLBACK_TIMEOUT_MS
  );
  return result.ok ? 'aligned' : 'failed';
}

interface UpdateFlowResult {
  result: DoUpdateResult;
  deferLockRelease?: boolean;
}

async function performUpdate(
  ctx: any,
  config: any,
  profile: ProfileDescriptor,
  params: DoUpdateParams & { hostBundleSource?: string },
  refresh: () => Promise<void>,
  onSuccessInvalidate: () => void,
  onReleaseDeferredLock: () => void
): Promise<UpdateFlowResult> {
  const { packageName } = params;
  const { dir: profileDir } = profile;
  const settings = readSettings(config);
  const registryTarget = resolveConfiguredTarget(settings);

  const origin = resolvePackageOrigin(profileDir, packageName, params.hostBundleSource);
  const currentVersion = readInstalledVersion(profileDir, packageName);
  if (!currentVersion) {
    return {
      result: { ok: false, packageName, error: '该插件未安装到当前 profile，无法更新', errorCode: ERROR_CODES.notInstalled }
    };
  }

  let registryUsed = registryTarget.url;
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

  if (!targetVersion || !parseSemver(targetVersion)) {
    return {
      result: { ok: false, packageName, error: '无法确定合法的目标版本', errorCode: ERROR_CODES.invalidTargetVersion }
    };
  }

  if (isProfileWriteLocked(profileDir)) {
    return {
      result: {
        ok: false,
        packageName,
        error: '原生插件管理器或其他操作正在修改当前 profile，请稍后再试',
        errorCode: ERROR_CODES.installInProgress
      }
    };
  }

  const snapshot = captureSnapshot(profileDir);
  let attempt = await installWithPolicyFallback(profile, packageName, targetVersion, origin.isGithub, spec, registryUsed);

  if (
    !attempt.ok &&
    !attempt.timedOut &&
    !isLockContentionFailure(attempt.output, profileDir) &&
    !isSupplyChainPolicyFailure(attempt.output) &&
    shouldFallbackToOfficial(settings, registryTarget)
  ) {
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
          error: '另一个安装或卸载操作正在占用配置锁，请稍后再试',
          errorCode: ERROR_CODES.installInProgress
        }
      };
    }
    const rollback = await rollbackAfterFailure(profileDir, packageName, currentVersion, snapshot, false, () =>
      alignNodeModulesAfterRollback(profile)
    );
    logWarning(ctx, `Install failed for ${packageName}@${targetVersion}: ${attempt.error || 'unknown'} (rollback=${rollback})`);
    return {
      result: {
        ok: false,
        packageName,
        targetVersion,
        source: origin.declaredSpec,
        rollback,
        error: attempt.timedOut ? '更新超时，已中止安装' : attempt.error || '安装失败',
        errorCode: attempt.timedOut ? ERROR_CODES.timeout : ERROR_CODES.installFailed
      }
    };
  }

  const installedVersion = readInstalledVersion(profileDir, packageName);
  const verified =
    installedVersion !== undefined &&
    parseSemver(installedVersion) !== null &&
    compareSemver(installedVersion, targetVersion) >= 0;

  if (!verified) {
    if (isLockContentionFailure('', profileDir)) {
      logWarning(ctx, `Verification failed under lock contention for ${packageName}`);
      return {
        result: {
          ok: false,
          packageName,
          targetVersion,
          source: origin.declaredSpec,
          rollback: 'failed',
          error: `安装后校验未通过：期望 ${targetVersion}，实际 ${installedVersion || '未知'}`,
          errorCode: ERROR_CODES.verificationFailed
        }
      };
    }
    const rollback = await rollbackAfterFailure(profileDir, packageName, currentVersion, snapshot, true, () =>
      alignNodeModulesAfterRollback(profile)
    );
    logWarning(
      ctx,
      `Verification failed for ${packageName}: expected ${targetVersion}, got ${installedVersion || 'unknown'} (rollback=${rollback})`
    );
    return {
      result: {
        ok: false,
        packageName,
        targetVersion,
        source: origin.declaredSpec,
        rollback,
        error: `安装后校验未通过：期望 ${targetVersion}，实际 ${installedVersion || '未知'}`,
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
        rollback: 'not-needed'
      }
    };
  }

  try {
    await refresh();
  } catch {}

  return {
    result: {
      ok: true,
      packageName,
      targetVersion: installedVersion,
      source: origin.declaredSpec,
      rollback: 'not-needed'
    }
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

interface ProbeCacheEntry {
  currentVersion: string;
  latestVersion: string | null;
  checkedAt: number;
}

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
    } catch {}
  };

  const runningProfiles = new Set<string>();
  let cacheEpoch = 0;
  const probeCache = new Map<string, Map<string, ProbeCacheEntry>>();
  const inFlightByKey = new Map<
    string,
    Promise<{ updatable: Record<string, string>; githubPackages: string[]; partialErrors: number }>
  >();

  const invalidateAllCaches = () => {
    cacheEpoch += 1;
    probeCache.clear();
    inFlightByKey.clear();
  };

  const invalidateProfileCaches = (profileDir: string) => {
    cacheEpoch += 1;
    for (const key of probeCache.keys()) {
      if (key.startsWith(`${profileDir}\0`)) probeCache.delete(key);
    }
    for (const key of inFlightByKey.keys()) {
      if (key.startsWith(`${profileDir}\0`)) inFlightByKey.delete(key);
    }
  };

  ctx.on?.('plugin-manager/changed', invalidateAllCaches);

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
              const profile = resolveActiveProfile(ctx, packageName);
              if (!existsSync(join(profile.dir, 'package.json'))) {
                return errorResponse({ packageName, hasUpdate: false }, ERROR_CODES.profileNotFound, '找不到可用的 DSH profile 目录');
              }
              const bundle = await readBundleInfo(ctx, packageName);
              const deps = readProfileDependencies(profile.dir);
              const declaredInProfile = Object.prototype.hasOwnProperty.call(deps, packageName);
              const diskVersion = readInstalledVersion(profile.dir, packageName);
              const blocked = bundleGuardError(packageName, bundle, { declaredInProfile, diskVersion });
              if (blocked) return errorResponse({ packageName, hasUpdate: false }, blocked.errorCode, blocked.error);

              const currentVersion = diskVersion!;
              const settings = readSettings(config);
              const registryTarget = resolveConfiguredTarget(settings);
              const { info, origin, registry } = await resolveRemotePackage(
                packageName,
                profile.dir,
                registryTarget,
                declaredInProfile ? deps[packageName] : bundle?.source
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
              logWarning(ctx, `Check failed for ${packageName || 'unknown'}: ${error?.message || 'unknown'}`);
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

    // 1b. Batch check all installed third-party packages.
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
              const mode: CheckAllMode =
                body?.mode === 'force' || body?.force === true
                  ? 'force'
                  : body?.mode === 'reconcile' || body?.reconcile === true
                    ? 'reconcile'
                    : 'startup';
              const rawKnown: Record<string, unknown> =
                body?.knownUpdates && typeof body.knownUpdates === 'object' ? body.knownUpdates : {};
              const clientRegistry = normalizeRegistryUrl(
                typeof body?.clientRegistry === 'string' ? body.clientRegistry : undefined
              );

              const settings = readSettings(config);
              const registryTarget = resolveConfiguredTarget(settings);
              const activeProfile = resolveActiveProfile(ctx);
              const cacheKey = `${activeProfile.dir}\0${registryTarget.url}`;
              const flightKey = `${cacheKey}\0${mode}`;

              const runBatch = async (): Promise<{
                updatable: Record<string, string>;
                githubPackages: string[];
                partialErrors: number;
              }> => {
                const batchEpoch = cacheEpoch;
                const installed = await listInstalledThirdPartyPackages(ctx);
                const now = Date.now();
                let profileProbeMap = probeCache.get(cacheKey);
                if (!profileProbeMap) {
                  profileProbeMap = new Map<string, ProbeCacheEntry>();
                  probeCache.set(cacheKey, profileProbeMap);
                }

                const clientRegistryMatches = !clientRegistry || clientRegistry === registryTarget.url;
                const updatable: Record<string, string> = {};
                const githubPackages: string[] = [];
                const toProbe: InstalledThirdPartyPackage[] = [];
                const fallbackKnownByPkg = new Map<string, string>();
                let partialErrors = 0;

                for (const item of installed) {
                  if (resolvePackageOrigin(item.dir, item.packageName, item.source).isGithub) {
                    githubPackages.push(item.packageName);
                  }
                  const cachedProbe = profileProbeMap.get(item.packageName);
                  const cachedProbeValid =
                    cachedProbe !== undefined &&
                    cachedProbe.currentVersion === item.currentVersion &&
                    now - cachedProbe.checkedAt < PROBE_CACHE_TTL_MS;

                  const clientKnownVer = clientRegistryMatches ? readTargetVersion(rawKnown[item.packageName]) : null;
                  if (typeof clientKnownVer === 'string' && compareSemver(clientKnownVer, item.currentVersion) > 0) {
                    fallbackKnownByPkg.set(item.packageName, clientKnownVer);
                  } else if (
                    cachedProbe?.latestVersion &&
                    cachedProbe.currentVersion === item.currentVersion &&
                    compareSemver(cachedProbe.latestVersion, item.currentVersion) > 0
                  ) {
                    fallbackKnownByPkg.set(item.packageName, cachedProbe.latestVersion);
                  }

                  // Only startup mode uses the short in-memory probe cache; force/reconcile always re-verify remotely.
                  if (mode === 'startup' && cachedProbeValid) {
                    if (cachedProbe.latestVersion && compareSemver(cachedProbe.latestVersion, item.currentVersion) > 0) {
                      updatable[item.packageName] = cachedProbe.latestVersion;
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
                        updatable[current.packageName] = info.version;
                      }
                    } catch (err: any) {
                      partialErrors += 1;
                      const code = err instanceof RemoteError ? err.errorCode : ERROR_CODES.offline;
                      logWarning(
                        ctx,
                        `Batch check failed for ${current.packageName} on ${safeRegistryUrl(registryTarget.url) || 'registry'}: ${err?.message || 'network error'}`
                      );
                      if (code === ERROR_CODES.offline || code === ERROR_CODES.timeout) {
                        const preserved = fallbackKnownByPkg.get(current.packageName);
                        if (preserved) {
                          updatable[current.packageName] = preserved;
                        }
                      }
                    }
                  }
                });

                await Promise.all(workers);
                return { updatable, githubPackages, partialErrors };
              };

              let task = mode === 'startup' ? inFlightByKey.get(flightKey) : undefined;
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
              const result: CheckAllResult = {
                ok: true,
                updatable,
                githubPackages,
                registry: safeRegistryUrl(registryTarget.url),
                alwaysShowDetailButton: settings.alwaysShowDetailButton,
                ...(partialErrors > 0 ? { partialErrors } : {})
              };
              return jsonResponse(result);
            } catch (error: any) {
              const errorCode = error instanceof RemoteError ? error.errorCode : ERROR_CODES.unknown;
              logWarning(ctx, `Batch check-all failed: ${error?.message || 'unknown'}`);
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
                return errorResponse(
                  { packageName: '' },
                  ERROR_CODES.invalidPackageName,
                  'packageName 必须是合法的 npm 包名',
                  400
                );
              }
              const targetVersion = readTargetVersion(body?.targetVersion);
              if (targetVersion === null) {
                return errorResponse(
                  { packageName },
                  ERROR_CODES.invalidTargetVersion,
                  'targetVersion 必须是合法的语义化版本',
                  400
                );
              }

              const profile = resolveActiveProfile(ctx, packageName);
              if (!existsSync(join(profile.dir, 'package.json'))) {
                return errorResponse({ packageName }, ERROR_CODES.profileNotFound, '找不到可用的 DSH profile 目录');
              }

              const bundle = await readBundleInfo(ctx, packageName);
              const deps = readProfileDependencies(profile.dir);
              const declaredInProfile = Object.prototype.hasOwnProperty.call(deps, packageName);
              const diskVersion = readInstalledVersion(profile.dir, packageName);
              const blocked = bundleGuardError(packageName, bundle, { declaredInProfile, diskVersion });
              if (blocked) return errorResponse({ packageName }, blocked.errorCode, blocked.error);

              if (runningProfiles.has(profile.dir) || isProfileWriteLocked(profile.dir)) {
                return errorResponse({ packageName }, ERROR_CODES.installInProgress, '另一个插件或原生安装任务正在进行，请稍后再试');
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
            } catch (error: any) {
              const errorCode = error instanceof RemoteError ? error.errorCode : ERROR_CODES.unknown;
              logWarning(ctx, `Update failed for ${packageName || 'unknown'}: ${error?.message || 'unknown'}`);
              return errorResponse(
                { packageName },
                errorCode,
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
      registerRoutes(getService(connCtx, ['connection']), connCtx);
    });
  }
}
