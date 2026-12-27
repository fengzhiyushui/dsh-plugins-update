import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolve } from 'node:path';
import { createStrictCordis4Context, loadBundledModule } from './_loader.mjs';
import * as backend from '../lib/index.js';

const {
  CHECK_ALL_PATH,
  CHECK_PATH,
  ERROR_CODES,
  OFFICIAL_REGISTRY,
  PLUGIN_NAME,
  REPORT_CONFLICT_PATH,
  UPDATE_PATH,
  UPDATER_REQUEST_HEADER
} = await loadBundledModule(resolve('src/types.ts'));

const MATURE_ISO = new Date(Date.now() - 72 * 60 * 60 * 1000).toISOString();
const FRESH_ISO = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();

function makePackument(latest, versionTimes = { [latest]: MATURE_ISO }) {
  const versions = {};
  for (const ver of Object.keys(versionTimes)) {
    versions[ver] = { version: ver };
  }
  return {
    'dist-tags': { latest },
    versions,
    time: versionTimes
  };
}

function createHostHarness({
  bundles = [],
  profileContext,
  settings = {},
  refreshHook,
  pluginMarket
} = {}) {
  const routes = new Map();
  const logs = [];
  let hmrReconcileCount = 0;
  const disabledBundles = [];

  const connection = {
    fetch: {
      register(entry) {
        routes.set(entry.path, entry);
        return () => routes.delete(entry.path);
      }
    }
  };
  const pluginManager = {
    async listBundles() {
      return bundles;
    },
    async setBundleEnabled(name, enabled) {
      if (!enabled) disabledBundles.push(name);
    }
  };
  const hmr = {
    async runExclusive(fn) {
      return fn();
    },
    async reconcileProfile() {
      hmrReconcileCount += 1;
      await refreshHook?.();
    }
  };

  const harness = createStrictCordis4Context({
    logs,
    services: {
      connection,
      pluginManager,
      hmr,
      ...(profileContext ? { profileContext } : {}),
      ...(pluginMarket ? { pluginMarket } : {})
    }
  });

  const config = {
    registry: { get: () => settings.registry ?? 'npmjs' },
    customRegistries: { get: () => settings.customRegistries ?? [] },
    fallbackToOfficial: { get: () => settings.fallbackToOfficial ?? true },
    alwaysShowDetailButton: { get: () => settings.alwaysShowDetailButton ?? false },
    allowFreshRelease: { get: () => settings.allowFreshRelease ?? false },
    allowUnreviewed: { get: () => settings.allowUnreviewed ?? false }
  };

  assert.deepEqual(backend.inject, []);
  backend.apply(harness.ctx, config);

  async function post(path, body, extraHeaders = {}) {
    const route = routes.get(path);
    assert.ok(route, `Expected route ${path} to be registered`);
    const req = new Request(`https://dsh.local${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [UPDATER_REQUEST_HEADER]: '1',
        ...extraHeaders
      },
      body: JSON.stringify(body)
    });
    const res = await route.fetch(req);
    return { status: res.status, json: await res.json() };
  }

  return {
    harness,
    logs,
    disabledBundles,
    post,
    getRefreshCount: () => hmrReconcileCount,
    cleanup() {
      harness.disposeAll();
    }
  };
}

function makeTempProfile(root, name, packages) {
  const dir = join(root, name);
  mkdirSync(join(dir, 'node_modules'), { recursive: true });
  const deps = {};
  for (const [pkgName, info] of Object.entries(packages)) {
    deps[pkgName] = info.spec ?? `^${info.version}`;
    const pkgDir = join(dir, 'node_modules', ...pkgName.split('/'));
    mkdirSync(pkgDir, { recursive: true });
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: pkgName, version: info.version }), 'utf8');
  }
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({ name: `dsh-profile-${name}`, private: true, dependencies: deps }),
    'utf8'
  );
  return dir;
}

test('Cordis 4 strict proxy: routes work without ctx.root access & custom profileContext stays isolated', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-upd-c4-'));
  const originalFetch = globalThis.fetch;
  try {
    // Another profile on disk should NEVER be touched when profileContext isolates active profile.
    makeTempProfile(root, 'desktop', { 'other-profile-plugin': { version: '1.0.0' } });
    const activeDir = makeTempProfile(root, 'work-profile-isolated', {
      'dsh-context': { version: '0.99.0' },
      'second-plugin': { version: '1.0.0' },
      'gh-plugin': { version: '0.5.0', spec: 'github:owner/gh-plugin#main' }
    });

    globalThis.fetch = async url => {
      const target = String(url);
      if (target.endsWith('/dsh-context')) {
        return new Response(JSON.stringify(makePackument('0.100.0')), { status: 200 });
      }
      if (target.endsWith('/second-plugin')) {
        return new Response(JSON.stringify(makePackument('1.2.0')), { status: 200 });
      }
      if (target.includes('/owner/gh-plugin@main/package.json')) {
        return new Response(JSON.stringify({ name: 'gh-plugin', version: '0.6.0' }), { status: 200 });
      }
      throw new Error(`Unexpected fetch URL: ${target}`);
    };

    const host = createHostHarness({
      profileContext: { name: 'work', dir: activeDir },
      settings: { allowUnreviewed: true },
      pluginMarket: {
        listIndexes: () => [{ url: 'https://market.example.test/index.json' }],
        entry: async () => null
      },
      bundles: [
        { name: 'dsh-context', installed: true, official: false, availability: 'profile', source: '^0.99.0' },
        { name: 'second-plugin', installed: true, official: false, availability: 'profile', source: '^1.0.0' },
        { name: 'gh-plugin', installed: true, official: false, availability: 'profile', source: 'github:owner/gh-plugin#main' }
      ]
    });

    try {
      // 1. Batch check detects multiple updates, reports githubPackages, & ignores other-profile-plugin
      const batchRes = await host.post(CHECK_ALL_PATH, {
        knownUpdates: { 'dsh-context': '0.99.1', 'other-profile-plugin': '9.9.9' },
        mode: 'startup'
      });
      assert.equal(batchRes.json.ok, true);
      assert.deepEqual(batchRes.json.updatable, {
        'dsh-context': '0.100.0',
        'second-plugin': '1.2.0',
        'gh-plugin': '0.6.0'
      });
      assert.deepEqual(batchRes.json.githubPackages, ['gh-plugin']);

      // 2. Reconcile must bypass stale knownUpdates and discover bumped 0.101.0 (Scenario #7 & review IV-2)
      globalThis.fetch = async url => {
        if (String(url).endsWith('/dsh-context')) {
          return new Response(JSON.stringify(makePackument('0.101.0')), { status: 200 });
        }
        if (String(url).includes('/owner/gh-plugin@main/package.json')) {
          return new Response(JSON.stringify({ name: 'gh-plugin', version: '0.6.0' }), { status: 200 });
        }
        return new Response(JSON.stringify(makePackument('1.2.0')), { status: 200 });
      };
      const reconcileRes = await host.post(CHECK_ALL_PATH, {
        knownUpdates: { 'dsh-context': '0.99.1' },
        mode: 'reconcile',
        reconcile: true
      });
      assert.equal(reconcileRes.json.updatable['dsh-context'], '0.101.0');

      // 3. Uninstall / native update reconciliation immediately drops uninstalled plugin (Scenarios #5 & #6)
      rmSync(join(activeDir, 'node_modules', 'second-plugin'), { recursive: true, force: true });
      rmSync(join(activeDir, 'node_modules', 'gh-plugin'), { recursive: true, force: true });
      const rawManifest = JSON.parse(readFileSync(join(activeDir, 'package.json'), 'utf8'));
      delete rawManifest.dependencies['second-plugin'];
      delete rawManifest.dependencies['gh-plugin'];
      writeFileSync(join(activeDir, 'package.json'), JSON.stringify(rawManifest), 'utf8');
      const afterUninstall = await host.post(CHECK_ALL_PATH, { mode: 'reconcile', reconcile: true });
      assert.deepEqual(afterUninstall.json.updatable, { 'dsh-context': '0.101.0' });
      assert.deepEqual(afterUninstall.json.githubPackages, []);

      // 4. Uninstalled arbitrary package MUST be rejected cleanly by /check and /update (P0-2)
      const checkMissing = await host.post(CHECK_PATH, { packageName: 'lodash', currentVersion: '0.0.0' });
      assert.equal(checkMissing.json.ok, false);
      assert.equal(checkMissing.json.errorCode, ERROR_CODES.notInstalled);

      const updateMissing = await host.post(UPDATE_PATH, { packageName: 'lodash', targetVersion: '4.17.21' });
      assert.equal(updateMissing.json.ok, false);
      assert.equal(updateMissing.json.errorCode, ERROR_CODES.notInstalled);

      // 5. Official package rejection works cleanly under strict Cordis 4 Proxy
      const updateOfficial = await host.post(UPDATE_PATH, { packageName: '@deepseek-ai/dsh-context' });
      assert.equal(updateOfficial.json.ok, false);
      assert.equal(updateOfficial.json.errorCode, ERROR_CODES.officialPlugin);
    } finally {
      host.cleanup();
    }
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(root, { recursive: true, force: true });
  }
});

test('Offline startup preserves trusted matching cache & logs redacted error (Scenario #9)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-upd-offline-'));
  const originalFetch = globalThis.fetch;
  try {
    const activeDir = makeTempProfile(root, 'active', { 'dsh-context': { version: '0.99.0' } });
    globalThis.fetch = async () => {
      throw new Error('connect ECONNREFUSED https://user:my-secret-token@registry.npmjs.org/dsh-context');
    };
    const host = createHostHarness({
      profileContext: { name: 'desktop', dir: activeDir },
      bundles: [{ name: 'dsh-context', installed: true, official: false, availability: 'profile' }]
    });
    try {
      const res = await host.post(CHECK_ALL_PATH, {
        knownUpdates: { 'dsh-context': '0.100.0', 'removed-plugin': '2.0.0' },
        clientRegistry: OFFICIAL_REGISTRY,
        mode: 'startup'
      });
      assert.equal(res.json.ok, true);
      assert.deepEqual(res.json.updatable, { 'dsh-context': '0.100.0' });
      assert.equal(res.json.partialErrors, 1);
      assert.ok(host.logs.some(l => l.level === 'warn'));
      assert.equal(host.logs.some(l => l.message.includes('my-secret-token')), false);

      // Different registry MUST NOT reuse old-registry cache offline
      const mismatchRes = await host.post(CHECK_ALL_PATH, {
        knownUpdates: { 'dsh-context': '0.100.0' },
        clientRegistry: 'https://registry.npmmirror.com/',
        mode: 'force'
      });
      assert.deepEqual(mismatchRes.json.updatable, {});
    } finally {
      host.cleanup();
    }
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(root, { recursive: true, force: true });
  }
});

test('SSRF redirect rejection, unsafe registry config rejection, and bounded response size', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-upd-ssrf-'));
  const originalFetch = globalThis.fetch;
  try {
    const activeDir = makeTempProfile(root, 'active', { 'dsh-context': { version: '0.99.0' } });

    // Unsafe custom registry config returns unsafeRegistry without leaking to official npm
    let npmCalled = false;
    globalThis.fetch = async url => {
      if (String(url).includes('registry.npmjs.org')) npmCalled = true;
      return new Response(JSON.stringify({ 'dist-tags': { latest: '0.100.0' } }), { status: 200 });
    };
    const unsafeHost = createHostHarness({
      profileContext: { name: 'desktop', dir: activeDir },
      settings: { registry: 'http://169.254.169.254/latest/' }
    });
    const unsafeCheck = await unsafeHost.post(CHECK_PATH, { packageName: 'dsh-context' });
    assert.equal(unsafeCheck.json.ok, false);
    assert.equal(unsafeCheck.json.errorCode, ERROR_CODES.unsafeRegistry);
    assert.equal(npmCalled, false);
    unsafeHost.cleanup();

    // Redirect to loopback / private IP is rejected on public fetchJson
    globalThis.fetch = async () =>
      new Response(null, { status: 302, headers: { location: 'https://127.0.0.1/secret.json' } });
    const redirectHost = createHostHarness({
      profileContext: { name: 'desktop', dir: activeDir },
      settings: { allowUnreviewed: true },
      pluginMarket: {
        listIndexes: () => [{ url: 'https://market.example.test/index.json' }],
        entry: async () => null
      }
    });
    const redirectCheck = await redirectHost.post(CHECK_PATH, { packageName: 'dsh-context' });
    assert.equal(redirectCheck.json.ok, false);
    assert.equal(redirectCheck.json.errorCode, ERROR_CODES.unsafeRegistry);
    redirectHost.cleanup();

    // Oversized JSON payload > 16 MiB is rejected cleanly
    globalThis.fetch = async () =>
      new Response(new Uint8Array(16 * 1024 * 1024 + 64), {
        status: 200,
        headers: { 'content-length': String(16 * 1024 * 1024 + 64) }
      });
    const bigHost = createHostHarness({
      profileContext: { name: 'desktop', dir: activeDir },
      settings: { allowUnreviewed: true },
      pluginMarket: {
        listIndexes: () => [{ url: 'https://market.example.test/index.json' }],
        entry: async () => null
      }
    });
    const bigCheck = await bigHost.post(CHECK_PATH, { packageName: 'dsh-context' });
    assert.equal(bigCheck.json.ok, false);
    assert.equal(bigCheck.json.errorCode, ERROR_CODES.offline);
    bigHost.cleanup();
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(root, { recursive: true, force: true });
  }
});

test('Lock contention, lockfile-less failure rollback, private fallback isolation, and self-update lock', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-upd-lock-'));
  const originalFetch = globalThis.fetch;
  try {
    const activeDir = makeTempProfile(root, 'active', {
      'dsh-plugins-update': { version: '0.2.8' },
      'corp-plugin': { version: '1.0.0' }
    });

    const mockPmScript = join(root, 'mock-pm.mjs');
    writeFileSync(
      mockPmScript,
      `
import { writeFileSync, mkdirSync, readFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
const args = process.argv.slice(2);
const mode = existsSyncMode();
function existsSyncMode() {
  try { return readFileSync(join(process.cwd(), 'mock-pm-mode.txt'), 'utf8').trim(); } catch { return 'ok'; }
}
const registryArg = args.find(a => a.startsWith('--registry=')) || '';
appendFileSync(join(process.cwd(), 'mock-pm-log.jsonl'), JSON.stringify({ args, registryArg, pid: process.pid }) + '\\n', 'utf8');
if (mode === 'create-lock-then-fail') {
  writeFileSync(join(process.cwd(), 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\\n', 'utf8');
  writeFileSync(join(process.cwd(), 'mock-lock-created.flag'), 'yes', 'utf8');
  const pkg = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8'));
  pkg.dependencies['corp-plugin'] = '^2.0.0';
  writeFileSync(join(process.cwd(), 'package.json'), JSON.stringify(pkg), 'utf8');
  process.exit(1);
}
if (mode === 'update-self') {
  const pkgDir = join(process.cwd(), 'node_modules', 'dsh-plugins-update');
  mkdirSync(pkgDir, { recursive: true });
  writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: 'dsh-plugins-update', version: '0.2.9' }), 'utf8');
  process.exit(0);
}
process.exit(1);
`,
      'utf8'
    );

    const customRegistry = 'https://npm.internal.corp/';
    globalThis.fetch = async url => {
      const target = String(url);
      if (target === `${customRegistry}corp-plugin`) {
        return new Response(JSON.stringify(makePackument('2.0.0')), { status: 200 });
      }
      if (target === `${customRegistry}${PLUGIN_NAME}`) {
        return new Response(JSON.stringify(makePackument('0.2.9')), { status: 200 });
      }
      throw new Error(`Unexpected fetch URL in private registry test: ${target}`);
    };

    const host = createHostHarness({
      profileContext: {
        name: 'custom-work',
        dir: activeDir,
        packageManager: { command: process.execPath, args: [mockPmScript], env: {} }
      },
      pluginMarket: {
        listIndexes: () => [{ url: 'https://market.example.test/index.json' }],
        entry: async () => null
      },
      settings: {
        registry: customRegistry,
        customRegistries: [{ name: 'Corp', url: customRegistry, allowPublicFallback: false }],
        fallbackToOfficial: true,
        allowUnreviewed: true
      }
    });

    try {
      // 1. Active writer lock held by same-process PluginManager rejects update before modifying files (Scenario #10)
      writeFileSync(join(activeDir, 'package.json.lock'), `${process.pid}\n`, 'utf8');
      const lockedRes = await host.post(UPDATE_PATH, { packageName: 'corp-plugin', targetVersion: '2.0.0' });
      assert.equal(lockedRes.json.ok, false);
      assert.equal(lockedRes.json.errorCode, ERROR_CODES.installInProgress);
      assert.equal(existsSync(join(activeDir, 'mock-pm-log.jsonl')), false);
      rmSync(join(activeDir, 'package.json.lock'), { force: true });

      // 2. Custom registry failure must NOT leak/fallback to registry.npmjs.org & must clean temp pnpm-lock.yaml (Scenario #11 & P1-6)
      writeFileSync(join(activeDir, 'mock-pm-mode.txt'), 'create-lock-then-fail', 'utf8');
      const logFile = join(activeDir, 'mock-pm-log.jsonl');
      const rollbackRes = await host.post(UPDATE_PATH, { packageName: 'corp-plugin', targetVersion: '2.0.0' });
      assert.equal(rollbackRes.json.ok, false);
      assert.equal(rollbackRes.json.rollback, 'restored');
      assert.equal(existsSync(join(activeDir, 'mock-lock-created.flag')), true);
      assert.equal(existsSync(join(activeDir, 'pnpm-lock.yaml')), false);
      const pmLogs = readFileSync(logFile, 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line));
      assert.equal(pmLogs.length, 1); // No fallback retry against npmjs.org!
      assert.equal(pmLogs[0].registryArg, `--registry=${customRegistry}`);
      const restoredPkg = JSON.parse(readFileSync(join(activeDir, 'package.json'), 'utf8'));
      assert.equal(restoredPkg.dependencies['corp-plugin'], '^1.0.0');

      // 3. Self-update keeps profile locked across delayed refresh() window (Scenario #12)
      writeFileSync(join(activeDir, 'mock-pm-mode.txt'), 'update-self', 'utf8');
      const selfRes = await host.post(UPDATE_PATH, { packageName: PLUGIN_NAME, targetVersion: '0.2.9' });
      assert.equal(selfRes.json.ok, true, `Unexpected self-update error: ${JSON.stringify(selfRes.json)}`);
      assert.equal(selfRes.json.targetVersion, '0.2.9');
      assert.equal(host.getRefreshCount(), 0);

      // Immediately trying another update during the 1500ms window must see installInProgress
      const concurrentSelf = await host.post(UPDATE_PATH, { packageName: 'corp-plugin', targetVersion: '2.0.0' });
      assert.equal(concurrentSelf.json.ok, false);
      assert.equal(concurrentSelf.json.errorCode, ERROR_CODES.installInProgress);

      // Wait past the 1500ms delayed refresh and verify lock releases after refresh
      await new Promise(resolve => setTimeout(resolve, 1700));
      assert.equal(host.getRefreshCount(), 1);
    } finally {
      host.cleanup();
    }
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(root, { recursive: true, force: true });
  }
});

test('Experimental gates: 24h cooling period, market review gate, and runtime conflict auto-disable', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-upd-exp-'));
  const originalFetch = globalThis.fetch;
  try {
    const activeDir = makeTempProfile(root, 'active', {
      'dsh-context': { version: '0.99.0' },
      'broken-plugin': { version: '1.0.0' }
    });
    // Mark broken-plugin enabled in manifest so disableConflictingPlugin exercises manager + disk state
    const pkgPath = join(activeDir, 'package.json');
    const pkgData = JSON.parse(readFileSync(pkgPath, 'utf8'));
    pkgData.dsh = { profile: { bundles: ['dsh-context', 'broken-plugin'] } };
    writeFileSync(pkgPath, JSON.stringify(pkgData, null, 2), 'utf8');

    globalThis.fetch = async url => {
      if (String(url).endsWith('/dsh-context')) {
        return new Response(
          JSON.stringify(makePackument('0.100.0', { '0.100.0': FRESH_ISO, '0.99.5': MATURE_ISO })),
          { status: 200 }
        );
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    };

    const host = createHostHarness({
      profileContext: { name: 'desktop', dir: activeDir },
      bundles: [
        { name: 'dsh-context', installed: true, official: false, availability: 'profile', enabled: true },
        { name: 'broken-plugin', installed: true, official: false, availability: 'profile', enabled: true }
      ],
      pluginMarket: {
        listIndexes: () => [{ url: 'https://market.example.test/index.json' }],
        entry: async (_url, pkgName) =>
          pkgName === 'dsh-context'
            ? {
                name: 'dsh-context',
                versions: [
                  { version: '0.100.0', source: { type: 'npm' } },
                  { version: '0.99.5', source: { type: 'npm' } }
                ]
              }
            : null
      },
      settings: { allowFreshRelease: false, allowUnreviewed: false }
    });

    try {
      // 1. Default strict policy skips <24h fresh 0.100.0 and recommends mature reviewed 0.99.5
      const checkRes = await host.post(CHECK_PATH, { packageName: 'dsh-context' });
      assert.equal(checkRes.json.ok, true);
      assert.equal(checkRes.json.hasUpdate, true);
      assert.equal(checkRes.json.latestVersion, '0.99.5');
      assert.equal(checkRes.json.isFreshRelease, false);
      assert.equal(checkRes.json.isUnreviewed, false);

      // 2. Attempting direct update to <24h fresh 0.100.0 returns freshReleaseBlocked
      const freshBlocked = await host.post(UPDATE_PATH, { packageName: 'dsh-context', targetVersion: '0.100.0' });
      assert.equal(freshBlocked.json.ok, false);
      assert.equal(freshBlocked.json.errorCode, ERROR_CODES.freshReleaseBlocked);

      // 3. Reporting runtime conflict auto-disables broken-plugin and persists conflict state
      const conflictRes = await host.post(REPORT_CONFLICT_PATH, {
        packageName: 'broken-plugin',
        reason: 'TypeError: cannot read property of undefined'
      });
      assert.equal(conflictRes.json.ok, true);
      assert.equal(conflictRes.json.disabled, true);
      assert.ok(host.disabledBundles.includes('broken-plugin'));
      assert.equal(conflictRes.json.conflict.pluginVersion, '1.0.0');
    } finally {
      host.cleanup();
    }
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(root, { recursive: true, force: true });
  }
});
