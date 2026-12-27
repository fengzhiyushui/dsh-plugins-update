import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { loadBundledModule } from './_loader.mjs';

const types = await loadBundledModule(resolve('src/types.ts'));
const internal = await loadBundledModule(resolve('src/internal.ts'));

function createTempProfile() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-upd-unit-'));
  mkdirSync(join(dir, 'node_modules'), { recursive: true });
  return dir;
}

test('SemVer & natural version comparisons', () => {
  assert.equal(types.compareSemver('0.100.0', '0.99.0'), 1);
  assert.equal(types.compareSemver('1.0.0', '1.0.0-alpha.1'), 1);
  assert.equal(types.compareSemver('1.0.0-beta.2', '1.0.0-beta.11'), -1);
  assert.equal(types.compareSemver('1.10', '1.2'), 1);
  assert.equal(internal.readTargetVersion('1.2.3'), '1.2.3');
  assert.equal(internal.readTargetVersion('v1.2.3'), '1.2.3');
  assert.equal(internal.readTargetVersion('^1.2.3'), null);
  assert.equal(internal.readTargetVersion('~1.2.3'), null);
  assert.equal(internal.readTargetVersion('invalid'), null);
});

test('SSRF host validation, HTTPS enforcement, and credential rejection', async () => {
  assert.equal(types.normalizeRegistryUrl('http://registry.npmjs.org/'), null);
  assert.equal(types.normalizeRegistryUrl('https://user:secret@example.com/npm'), null);
  assert.equal(types.normalizeRegistryUrl('https://localhost:4873/'), null);
  assert.equal(types.normalizeRegistryUrl('https://sub.localhost/npm'), null);
  assert.equal(types.normalizeRegistryUrl('https://127.0.0.1/'), null);
  assert.equal(types.normalizeRegistryUrl('https://2130706433/'), null); // decimal 127.0.0.1
  assert.equal(types.normalizeRegistryUrl('https://0x7f.0.0.1/'), null);
  assert.equal(types.normalizeRegistryUrl('https://[::1]/'), null);
  assert.equal(types.normalizeRegistryUrl('https://[::ffff:127.0.0.1]/'), null);
  assert.equal(types.normalizeRegistryUrl('https://[::ffff:169.254.169.254]/'), null);
  assert.equal(types.normalizeRegistryUrl('https://169.254.169.254/latest/meta-data/'), null);
  assert.equal(types.normalizeRegistryUrl('https://100.100.100.200/latest/meta-data/'), null);
  assert.equal(types.normalizeRegistryUrl('https://metadata.google.internal/'), null);
  assert.equal(types.normalizeRegistryUrl('https://[fe80::1]/'), null);

  assert.equal(types.normalizeRegistryUrl('https://registry.npmmirror.com'), 'https://registry.npmmirror.com/');
  // Corporate private HTTPS registries remain allowed unless blockPrivateNetworks=true
  assert.equal(types.normalizeRegistryUrl('https://10.0.5.12:4873'), 'https://10.0.5.12:4873/');
  assert.equal(types.isDisallowedHost('10.0.5.12', false), false);
  assert.equal(types.isDisallowedHost('10.0.5.12', true), true);
  assert.equal(types.isDisallowedHost('192.168.1.50', true), true);

  const badTarget = types.resolveConfiguredRegistry('http://evil.internal/');
  assert.equal(badTarget.valid, false);
  assert.notEqual(badTarget.url, types.OFFICIAL_REGISTRY);

  await assert.rejects(
    () =>
      internal.assertResolvedAddressSafe('rebind.example', {
        lookupFn: async () => [{ address: '127.0.0.1' }]
      }),
    err => err.errorCode === types.ERROR_CODES.unsafeRegistry
  );
  await assert.rejects(
    () =>
      internal.assertResolvedAddressSafe('rebind-imds.example', {
        lookupFn: async () => [{ address: '169.254.169.254' }]
      }),
    err => err.errorCode === types.ERROR_CODES.unsafeRegistry
  );
  await internal.assertResolvedAddressSafe('public.example', {
    lookupFn: async () => [{ address: '104.16.1.2' }]
  });
});

test('Public mirror vs custom private registry official fallback rules', () => {
  const settings = {
    registry: 'https://npm.internal.corp/',
    customRegistries: [
      { name: 'Corp', url: 'https://npm.internal.corp/' },
      { name: 'PublicMirror', url: 'https://mirrors.example.com/npm/', allowPublicFallback: true }
    ],
    fallbackToOfficial: true,
    alwaysShowDetailButton: false
  };
  assert.equal(internal.shouldFallbackToOfficial(settings, types.resolveConfiguredRegistry('npmmirror')), true);
  assert.equal(
    internal.shouldFallbackToOfficial(settings, types.resolveConfiguredRegistry('https://npm.internal.corp/')),
    false
  );
  assert.equal(
    internal.shouldFallbackToOfficial(settings, types.resolveConfiguredRegistry('https://mirrors.example.com/npm/')),
    true
  );
});

test('parseGithubSource handles refs, 40-char SHAs, and subpaths', () => {
  assert.deepEqual(
    internal.parseGithubSource(
      'https://github.com/org/repo.git#v2.0&0123456789abcdef0123456789abcdef01234567&path:packages/plugin/../sub'
    ),
    {
      owner: 'org',
      repo: 'repo',
      ref: 'v2.0',
      subpath: 'packages/plugin/sub'
    }
  );
});

test('applyMinimumReleaseAgeExemptionYaml replaces stale versions instead of accumulating', () => {
  const initial = internal.applyMinimumReleaseAgeExemptionYaml(null, 'foo', '1.0.0');
  assert.match(initial, /foo@1\.0\.0/);

  const updated = internal.applyMinimumReleaseAgeExemptionYaml(initial, 'foo', '1.1.0');
  assert.equal(updated.includes('1.0.0'), false);
  assert.match(updated, /foo@1\.1\.0/);

  const cleanedMulti = internal.applyMinimumReleaseAgeExemptionYaml(
    'minimumReleaseAgeExclude:\n  - bar@2.0.0\n  - foo@1.0.0 || 1.1.0\n',
    'foo',
    '1.2.0'
  );
  assert.match(cleanedMulti, /- bar@2\.0\.0\n  - foo@1\.2\.0/);
  assert.equal(cleanedMulti.includes('1.0.0'), false);

  const inline = internal.applyMinimumReleaseAgeExemptionYaml(
    'minimumReleaseAgeExclude: [bar@2.0.0, foo@1.0.0]\n',
    'foo',
    '1.3.0'
  );
  assert.match(inline, /- bar@2\.0\.0\n  - foo@1\.3\.0/);

  const exactAll = 'minimumReleaseAgeExclude:\n  - foo\n';
  assert.equal(internal.applyMinimumReleaseAgeExemptionYaml(exactAll, 'foo', '1.4.0'), exactAll);
});

test('bundleGuardError rejects uninstalled and official packages strictly', () => {
  assert.equal(
    internal.bundleGuardError('@deepseek-ai/dsh-context', undefined, { declaredInProfile: true, diskVersion: '1.0.0' })
      ?.errorCode,
    types.ERROR_CODES.officialPlugin
  );
  // P0 fix: uninstalled package when bundle === undefined MUST be rejected.
  assert.equal(
    internal.bundleGuardError('lodash', undefined, { declaredInProfile: false, diskVersion: undefined })?.errorCode,
    types.ERROR_CODES.notInstalled
  );
  // Missing node_modules on disk MUST be rejected.
  assert.equal(
    internal.bundleGuardError('foo', { name: 'foo', installed: true, availability: 'profile' }, {
      declaredInProfile: true,
      diskVersion: undefined
    })?.errorCode,
    types.ERROR_CODES.notInstalled
  );
  // Valid installed third-party bundle passes even when bundle service is unavailable.
  assert.equal(
    internal.bundleGuardError('dsh-context', undefined, { declaredInProfile: true, diskVersion: '0.99.0' }),
    undefined
  );
});

test('isProfileWriteLocked, restoreSnapshot, and rollbackAfterFailure verify disk truth', async () => {
  const dir = createTempProfile();
  try {
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ dependencies: { foo: '1.0.0' } }), 'utf8');
    mkdirSync(join(dir, 'node_modules', 'foo'), { recursive: true });
    writeFileSync(join(dir, 'node_modules', 'foo', 'package.json'), JSON.stringify({ name: 'foo', version: '1.0.0' }));

    assert.equal(internal.isProfileWriteLocked(dir), false);

    // Same-process native PluginManager writer lock uses process.pid!
    writeFileSync(join(dir, 'package.json.lock'), `${process.pid}\n`, 'utf8');
    assert.equal(internal.isProfileWriteLocked(dir), true);

    const snapshot = internal.captureSnapshot(dir);
    assert.equal(snapshot.lockfile, null);

    // Must refuse to overwrite manifest while locked
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ dependencies: { foo: '2.0.0' } }), 'utf8');
    assert.equal(internal.restoreSnapshot(dir, snapshot), false);
    assert.match(readFileSync(join(dir, 'package.json'), 'utf8'), /2\.0\.0/);

    // Once lock is released, restoreSnapshot deletes newly created pnpm-lock.yaml and restores package.json
    rmSync(join(dir, 'package.json.lock'), { force: true });
    writeFileSync(join(dir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n', 'utf8');
    writeFileSync(join(dir, 'pnpm-workspace.yaml'), 'packages:\n  - .\n', 'utf8');
    assert.equal(internal.restoreSnapshot(dir, snapshot), true);
    assert.equal(existsSync(join(dir, 'pnpm-lock.yaml')), false);
    assert.equal(existsSync(join(dir, 'pnpm-workspace.yaml')), false);
    assert.match(readFileSync(join(dir, 'package.json'), 'utf8'), /1\.0\.0/);

    // Without original lockfile: if node_modules drifted before failure, rollback MUST report 'failed' (never false 'restored')
    writeFileSync(join(dir, 'node_modules', 'foo', 'package.json'), JSON.stringify({ name: 'foo', version: '1.1.0' }));
    const driftedRes = await internal.rollbackAfterFailure(dir, 'foo', '1.0.0', snapshot, false, async () => 'aligned');
    assert.equal(driftedRes, 'failed');

    // With original lockfile: if pnpm align is skipped or fails, rollback MUST report 'failed'
    writeFileSync(join(dir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n', 'utf8');
    const snapWithLock = internal.captureSnapshot(dir);
    assert.equal(
      await internal.rollbackAfterFailure(dir, 'foo', '1.0.0', snapWithLock, false, async () => 'skipped'),
      'failed'
    );
    // Only returns 'restored' when alignment runs AND disk version actually matches previousVersion
    assert.equal(
      await internal.rollbackAfterFailure(dir, 'foo', '1.0.0', snapWithLock, false, async d => {
        writeFileSync(join(d, 'node_modules', 'foo', 'package.json'), JSON.stringify({ name: 'foo', version: '1.0.0' }));
        return 'aligned';
      }),
      'restored'
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
