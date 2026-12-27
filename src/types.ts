/** Official npm registry. */
export const OFFICIAL_REGISTRY = 'https://registry.npmjs.org/';
/** Domestic mirror used by DSH itself. */
export const DOMESTIC_REGISTRY = 'https://registry.npmmirror.com/';

/** Plugin package and Cordis service identifier. */
export const PLUGIN_NAME = 'dsh-plugins-update';
/** Package scope prefix reserved for official DSH plugins. */
export const OFFICIAL_PACKAGE_PREFIX = '@deepseek-ai/';

/** Locale namespace owned by this plugin's client dictionaries. */
export const LOCALE_NAMESPACE = PLUGIN_NAME;

/** Custom anti-CSRF header required on all updater HTTP API calls. */
export const UPDATER_REQUEST_HEADER = 'x-dsh-updater';

/** HTTP paths served by the backend half. */
export const CHECK_PATH = '/api/dsh-plugins-update/check';
export const CHECK_ALL_PATH = '/api/dsh-plugins-update/check-all';
export const UPDATE_PATH = '/api/dsh-plugins-update/update';
export const REPORT_CONFLICT_PATH = '/api/dsh-plugins-update/report-conflict';

/** Machine-readable error codes. */
export const ERROR_CODES = {
  invalidPackageName: 'invalid-package-name',
  invalidTargetVersion: 'invalid-target-version',
  officialPlugin: 'official-plugin',
  notInstalled: 'not-installed',
  profileNotFound: 'profile-not-found',
  installInProgress: 'install-in-progress',
  offline: 'offline',
  installFailed: 'install-failed',
  timeout: 'timeout',
  verificationFailed: 'verification-failed',
  rollbackFailed: 'rollback-failed',
  freshReleaseBlocked: 'fresh-release-blocked',
  unreviewedBlocked: 'unreviewed-blocked',
  unsafeRegistry: 'unsafe-registry',
  forbidden: 'forbidden',
  unknown: 'unknown'
} as const;

export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES];

/** Registry selection stored in the plugin config. No automatic mode. */
export type RegistryChoice = 'npmjs' | 'npmmirror' | string;

export interface CustomRegistry {
  name: string;
  url: string;
  /** Allow automatic fallback to registry.npmjs.org if this registry fails; keep false for private registries. */
  allowPublicFallback?: boolean;
}

export interface PluginSettings {
  registry: RegistryChoice;
  customRegistries: CustomRegistry[];
  fallbackToOfficial: boolean;
  alwaysShowDetailButton: boolean;
  allowFreshRelease: boolean;
  allowUnreviewed: boolean;
}

export interface PluginConflictInfo {
  pluginVersion: string;
  hostVersion?: string;
  reason?: string;
}

export interface CheckUpdateParams {
  packageName: string;
  currentVersion?: string;
}

export interface CheckUpdateResult {
  ok: boolean;
  packageName: string;
  currentVersion?: string;
  latestVersion?: string;
  hasUpdate: boolean;
  source?: string;
  isGithub?: boolean;
  isFreshRelease?: boolean;
  isUnreviewed?: boolean;
  registry?: string;
  alwaysShowDetailButton?: boolean;
  allowFreshRelease?: boolean;
  allowUnreviewed?: boolean;
  conflict?: PluginConflictInfo;
  error?: string;
  errorCode?: ErrorCode | string;
}

export interface ReportConflictParams {
  packageName: string;
  reason?: string;
}

export interface ReportConflictResult {
  ok: boolean;
  packageName: string;
  disabled?: boolean;
  conflict?: PluginConflictInfo;
  error?: string;
  errorCode?: ErrorCode | string;
}

export type CheckAllMode = 'startup' | 'reconcile' | 'force';

export interface CheckAllParams {
  knownUpdates?: Record<string, string>;
  clientRegistry?: string;
  mode?: CheckAllMode;
  force?: boolean;
  reconcile?: boolean;
}

export interface CheckAllResult {
  ok: boolean;
  updatable: Record<string, string>;
  conflicts?: Record<string, PluginConflictInfo>;
  githubPackages?: string[];
  hostVersion?: string;
  registry?: string;
  alwaysShowDetailButton?: boolean;
  allowFreshRelease?: boolean;
  allowUnreviewed?: boolean;
  partialErrors?: number;
  error?: string;
  errorCode?: ErrorCode | string;
}

export interface DoUpdateParams {
  packageName: string;
  targetVersion?: string;
}

export interface DoUpdateResult {
  ok: boolean;
  packageName: string;
  targetVersion?: string;
  source?: string;
  rollback?: 'not-needed' | 'restored' | 'failed';
  error?: string;
  errorCode?: ErrorCode | string;
}

export interface SlotActionSubject {
  kind: string;
  pkg?: {
    name: string;
    version?: string;
    installed?: boolean;
    availability?: string;
    removable?: boolean;
    official?: boolean;
    enabled?: boolean;
    source?: string;
    update?: 'registry' | 'git' | string;
    [key: string]: any;
  };
}

export interface SlotActionProps {
  subject: SlotActionSubject;
}

/** Check whether a package name belongs to the official DSH scope. */
export function isOfficialPackageName(packageName: string | undefined | null): boolean {
  return typeof packageName === 'string' && packageName.startsWith(OFFICIAL_PACKAGE_PREFIX);
}

/** Check whether an IP or hostname resolves to loopback, link-local, unique-local, or cloud metadata ranges. */
export function isDisallowedHost(hostname: string | undefined | null, blockPrivateNetworks = false): boolean {
  let host = String(hostname || '')
    .trim()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '')
    .toLowerCase();
  if (!host) return true;

  // Canonicalize decimal/hex/octal IPv4 forms via URL parser when called directly without new URL().
  if (!host.includes(':')) {
    try {
      const canonical = new URL(`https://${host}`).hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase();
      if (canonical) host = canonical;
    } catch {}
  }

  // Strip IPv6 zone index if present (e.g. fe80::1%eth0).
  const zoneIdx = host.indexOf('%');
  if (zoneIdx >= 0) host = host.slice(0, zoneIdx);
  if (!host) return true;

  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === '0.0.0.0' ||
    host === '::' ||
    host === '::1' ||
    host === '::ffff:0:0' ||
    host === 'metadata.google.internal' ||
    host === 'metadata.goog' ||
    host === '100.100.100.200'
  ) {
    return true;
  }

  // Normalize IPv4-mapped IPv6 forms (e.g. ::ffff:127.0.0.1 or ::ffff:7f00:1) to dotted IPv4 when possible.
  let ipv4 = /^\d+\.\d+\.\d+\.\d+$/.test(host) ? host : '';
  if (!ipv4) {
    const dottedMapped = host.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
    if (dottedMapped) {
      ipv4 = dottedMapped[1];
    } else {
      const hexMapped = host.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
      if (hexMapped) {
        const hi = Number.parseInt(hexMapped[1], 16);
        const lo = Number.parseInt(hexMapped[2], 16);
        ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      }
    }
  }

  if (ipv4) {
    const parts = ipv4.split('.').map(n => Number.parseInt(n, 10));
    if (parts.length === 4 && parts.every(n => Number.isInteger(n) && n >= 0 && n <= 255)) {
      const [a, b, c, d] = parts;
      if (a === 0 || a === 127) return true; // "This" network / loopback
      if (a === 169 && b === 254) return true; // Link-local & AWS/Azure/GCP IMDS
      if (a === 100 && b === 100 && c === 100 && d === 200) return true; // Alibaba Cloud IMDS
      if (blockPrivateNetworks) {
        if (a === 10) return true;
        if (a === 172 && b >= 16 && b <= 31) return true;
        if (a === 192 && b === 168) return true;
        if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
      }
      return false;
    }
  }

  // IPv6 link-local (fe80::/10) and unique-local (fc00::/7) when blocking private ranges or always link-local.
  if (/^fe[89ab][0-9a-f]?:/i.test(host)) return true;
  if (/^::0*1$/.test(host) || /^0+:0+:0+:0+:0+:0+:0+:[01]$/.test(host)) return true;
  if (blockPrivateNetworks && /^f[cd][0-9a-f]{2}:/i.test(host)) return true;
  return false;
}

/** Normalize an HTTPS registry URL without embedded credentials or loopback/link-local/metadata hosts. */
export function normalizeRegistryUrl(url: string | undefined | null): string | null {
  if (typeof url !== 'string') return null;
  const trimmed = url.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) return null;
  if (isDisallowedHost(parsed.hostname)) return null;
  if (!parsed.pathname.endsWith('/')) parsed.pathname += '/';
  parsed.hash = '';
  parsed.search = '';
  return parsed.href;
}

export interface ConfiguredRegistry {
  kind: 'official' | 'mirror' | 'custom';
  url: string;
  valid: boolean;
}

/** Resolve a stored registry choice strictly, flagging invalid/unsafe custom URLs instead of silently leaking to official npm. */
export function resolveConfiguredRegistry(registry: string | undefined | null): ConfiguredRegistry {
  const trimmed = typeof registry === 'string' ? registry.trim() : '';
  if (!trimmed || trimmed === 'npmjs' || trimmed === 'auto') {
    return { kind: 'official', url: OFFICIAL_REGISTRY, valid: true };
  }
  if (trimmed === 'npmmirror') {
    return { kind: 'mirror', url: DOMESTIC_REGISTRY, valid: true };
  }
  const normalized = normalizeRegistryUrl(trimmed);
  if (!normalized) {
    return { kind: 'custom', url: trimmed, valid: false };
  }
  if (normalized === OFFICIAL_REGISTRY) {
    return { kind: 'official', url: normalized, valid: true };
  }
  if (normalized === DOMESTIC_REGISTRY) {
    return { kind: 'mirror', url: normalized, valid: true };
  }
  return { kind: 'custom', url: normalized, valid: true };
}

/** Resolve a stored registry choice ('npmjs' | 'npmmirror' | custom URL) to a normalized URL. */
export function resolveRegistryUrl(registry: string | undefined | null): string {
  const resolved = resolveConfiguredRegistry(registry);
  return resolved.valid ? resolved.url : OFFICIAL_REGISTRY;
}

export interface ParsedSemver {
  core: number[];
  prerelease: string[];
}

export function parseSemver(input: string): ParsedSemver | null {
  const match = String(input || '')
    .trim()
    .replace(/^[v^~]/, '')
    .match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/);
  if (!match) return null;
  return {
    core: [Number(match[1]), Number(match[2]), Number(match[3])],
    prerelease: match[4] ? match[4].split('.') : []
  };
}

function compareNaturalVersionTokens(left: string, right: string): number {
  const cleanLeft = String(left || '').trim().replace(/^[v^~]/, '');
  const cleanRight = String(right || '').trim().replace(/^[v^~]/, '');
  if (cleanLeft === cleanRight) return 0;
  const aTokens = cleanLeft.split(/[.-]+/).filter(Boolean);
  const bTokens = cleanRight.split(/[.-]+/).filter(Boolean);
  const len = Math.max(aTokens.length, bTokens.length);
  for (let i = 0; i < len; i++) {
    const x = aTokens[i];
    const y = bTokens[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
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

export function compareSemver(left: string, right: string): number {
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
    if (x === undefined) return -1;
    if (y === undefined) return 1;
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

export function versionGte(installed: string | undefined, target: string | undefined): boolean {
  if (!installed || !target) return false;
  return compareSemver(installed, target) >= 0;
}
