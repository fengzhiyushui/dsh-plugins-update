# Changelog

All notable changes to this project will be documented in this file.

## [0.2.10-exp.1] - 2026-12-27 (Experimental)

### Changed
- Synced `main` `v0.2.9` fixes into `experimental`: Cordis 4 `ctx.root` removal, `profileContext` isolation, writer lock & truthful rollback verification, strict SSRF/DNS/redirect/size/custom-fallback hardening, DSH `0.4.0-rc.1` row/theme/borderless settings polish, `githubPackages` first-frame detection, and automated test suite.

## [0.2.9] - 2026-12-27

### Added
- Adapted installed list row badges, safe right padding on `div[data-plugin-package]` rows, borderless native-aligned settings sections, `size="md"` Hero detail buttons, DSH `0.4.0` theme tokens (fixing Dark Mode token fallbacks), GitHub first-frame recognition (`githubPackages`), and native update detection (`[data-plugin-package]`, `[role="img"][aria-label]`) for DSH `0.4.0-alpha.1` / `0.4.0-rc.1` alongside `< 0.4` layouts.
- Added automated unit, SSRF/rollback/YAML policy, client DOM/slot, and strict Cordis 4 Proxy integration tests (`pnpm test` and `pnpm run typecheck`, integrated into CI).

### Fixed
- **Cordis 4 backend crash**: Removed remaining `ctx.root` / `ctx?.root` property reads in `getService`, `readAllBundles`, and `refreshAfterInstall` that threw `cannot get property "root" without inject` on startup batch check (`/check-all`), `/check`, and `/update`.
- **Active profile isolation**: Preferred `ctx.get('profileContext')` (`name`, `dir`, `packageManager`) and isolated `DSH_PROFILE` environments so custom profiles never read or mutate other profiles, and forwarded desktop `packageManager` / `DSH_DESKTOP_NODE_EXECUTABLE` context to fallback commands.
- **Installed package guard**: Required `/check` and `/update` targets to be declared/installed in the active profile with a readable on-disk `package.json` version (blocking arbitrary uninstalled npm packages when `bundle === undefined` and rejecting `0.0.0` fallbacks).
- **Writer lock & truthful rollback**: Checked `<profileDir>/package.json.lock` (including same-process `process.pid` locks held by native `PluginManager`) and `.plugin-manager/run.json` before mutating manifests or restoring snapshots, skipped snapshot overwrites on `FILE_LOCK_TIMEOUT` contention, deleted newly generated `pnpm-lock.yaml` files when `snapshot.lockfile === null`, and re-verified disk versions before reporting `rollback: 'restored'`.
- **Self-update concurrency lock**: Kept `runningProfiles` held across the delayed 1500ms `refreshAfterInstall()` window during self-updates.
- **Sidebar & refresh sync**: Triggered forced remote reconciliation when DSH's native refresh (`aria-busy`) finishes or native update indicators appear, reconciled on plugin uninstalls/updates (including same-session downgrades), added redacted diagnostics (`ctx.logger` & `console.warn`), preserved valid cached entries on offline startup failures, capped batch check-all wait window at `60s`, isolated in-flight tasks by `(profileDir, registry, mode)`, and filtered irrelevant `MutationObserver` DOM churn.
- **Private type surface & hygiene**: Pruned stale versions for the same package when writing `minimumReleaseAgeExclude` in `pnpm-workspace.yaml` and moved internal helpers out of `lib/index.d.ts`.

### Security
- **Registry SSRF & supply-chain hardening**: Enforced credential-free HTTPS URLs in `normalizeRegistryUrl` and `assertSafeRemoteUrl`, blocked loopback/link-local/cloud-metadata hosts (including decimal/hex/IPv6-mapped representations and DNS-resolved loopback/IMDS answers), validated manual redirects (`redirect: 'manual'`), bounded JSON response payloads to `4 MiB`, and prevented custom/private registries from falling back to public `registry.npmjs.org` unless explicitly authorized (`allowPublicFallback`).
- Strict `parseSemver` validation on remote version responses and numeric-token fallback in `compareSemver`.

## [0.2.9-exp.1] - 2026-12-22 (Experimental)

### Fixed
- Synced `main` `v0.2.8` Cordis 4 `getClientService` (`ctx.get(...)`) fix into `experimental` and guarded `ctx.host` / `ctx.app` lookups via `getService` in `detectHostVersion`.

## [0.2.8] - 2026-12-22

### Fixed
- Fixed `cannot get property "configForms" without inject` (and silent `ctx.config` / `ctx.locale` access errors) on Cordis 4 / DSH `0.3.0` by reading optional services strictly through `ctx.get(...)` via `getClientService` before falling back to lazy `ctx.inject(...)`.

## [0.2.8-exp.1] - 2026-12-22 (Experimental)

### Changed
- Synced `main` `v0.2.7` DSH `0.3.0-rc.4` adaptations into `experimental`: React `^18.0.0 || ^19.0.0` `peerDependencies`, `@types/react@19`, Node.js 24 CI, `@deepseek-ai/dsh-client-ui-primitives/client` subpath probe with package-root fallback, 8-locale native `Update available` tag deduplication, and `scopeCtx.effect` route lifecycle binding.

## [0.2.7] - 2026-12-22

### Added
- Adapted for DSH `0.2.3-alpha.2` ~ `0.3.0-rc.4` (React 19 client runtime, Node.js 24 baseline, and dynamic `ui-primitives` / `ui-slots` `/client` plugin packages), widening `peerDependencies` to React `^18.0.0 || ^19.0.0` and upgrading `@types/react` / `@types/react-dom` to `^19.0.0`.
- Merged upgrade-resilience wrappers from `experimental` (`loadDshPrimitives` probing `@deepseek-ai/dsh-client-ui-primitives/client` with package-root fallback, `SafeErrorBoundary`, `SafeButton`, `SafeTag`, `SafeSwitch`, and `SafeModal`) so host UI changes never crash the Plugins page.
- Upgraded `RegistrySettingsCard` toggles (`fallbackToOfficial`, `alwaysShowDetailButton`) to DSH native `Switch` (`SafeSwitch`) with accessible `<label>` bindings and `role="status"` / `role="alert"` semantics.
- Expanded `NATIVE_UPDATE_LABELS` deduplication in `src/client.tsx` to cover all 8 UI locales shipped in DSH `0.3.0-rc.4` (`zh`, `en`, `ja`, `es`, `fr`, `de`, `ru`, `pt`).

### Changed
- Decoupled Cordis service dependencies (`inject = []` on backend with lazy `connection` binding and `ctx.root` lookup; `inject = ['slots']` on client with `DynamicLocaleBridge` and lazy `locale` / `configForms` binding; guarded `Schema` creation) to survive future DSH service lifecycle changes.
- Updated CI workflow to Node.js 24 and updated compatibility notes in `README.md` and `README_zh.md` through DSH `0.3.0-rc.4`.

### Security
- Merged security hardening from `experimental`: replaced global `--config.minimum-release-age=0` CLI override with targeted single-package `minimumReleaseAgeExclude` entries (`<pkg>@<version>`) in `pnpm-workspace.yaml` (included in atomic snapshot rollback), preserving 24h release-cooling protection on transitive dependencies.
- Required the `x-dsh-updater: 1` anti-CSRF header and `application/json` content type on all updater POST routes, and removed untrusted client `body.source` from `/check` and `/update` (origin now resolves strictly from local profile manifests and host bundle metadata).
- Replaced full `process.env` inheritance in `createChildEnv` with a minimal allowlist of runtime/proxy variables, added `--ignore-scripts` on `pnpm` CLI fallback installs, added atomic file writes (`writeFileAtomicSync`), and added profile/spec and package path containment checks.

## [0.2.7-exp.2] - 2026-11-26 (Experimental)

### Added
- Added startup conflict auto-disable guard (`runStartupConflictScan`, `disableConflictingPlugin`) and crash-loop sentinel in `src/index.ts` that automatically disables conflicting third-party plugins via `pluginManager.setBundleEnabled(..., false)` (with atomic `package.json` fallback) while keeping them disabled until manually re-enabled by the user after updating.
- Added `/api/dsh-plugins-update/report-conflict` endpoint and lightweight frontend error/unhandledrejection stack attribution to auto-disable crashing third-party plugins at runtime.
- Added orthogonal red/blue conflict vs update indicators across all three UI surfaces: sidebar (`[red] [blue]` in expanded mode, red badge + blue dot in collapsed mode), installed plugin rows (`Disabled (conflict)` and `Update available` side by side), and plugin detail page header badge (`plugins.detail.badge`).
- Added `SafeSwitch` (wrapping native `Switch` from `@deepseek-ai/dsh-client-ui-primitives` with native HTML/CSS pill toggle fallback) and upgraded settings into 4 independent switches (`fallbackToOfficial`, `alwaysShowDetailButton`, plus off-by-default high-risk toggles `allowFreshRelease` and `allowUnreviewed` gated by danger confirmation modals).
- Added market security review verification (`pluginMarket` configured indexes with automatic Format-1 fallback to `awesome-dsh-plugin.com` / `dshmarket.com` / `dsh-plugin-catalog` mirrors when empty) and `<24h` npm publication timestamp inspection via full packument metadata.
- Added fallback activation on detail pages (`UpdaterActionButton`) whenever DSH native updates are unavailable (`isFreshRelease`, Git / GitHub sources, or non-official registries) with single-step direct installation.

### Changed
- Replaced the experimental Rescue Center modal, floating banner, `/diagnose`, and `/rescue` routes with the silent startup auto-disable guard and in-place orthogonal badges.
- Decoupled plugin entrypoints from optional Cordis services (`inject = []` on backend, `inject = ['slots']` on client, guarded `require` for `@deepseek-ai/dsh-client-ui-primitives`, and `try/catch` around `Schema`) so future DSH UI/service changes never hang `dsh-plugins-update`.
- Removed emojis from UI strings (`src/locales.ts`) and added explicit accessible `<label>` elements and `role="alert"` validation on custom registry inputs.

### Security
- Replaced global `--config.minimum-release-age=0` CLI override with targeted single-package `minimumReleaseAgeExclude` entries (`<pkg>@<version>`) in `pnpm-workspace.yaml` (included in atomic snapshot rollback), preserving 24h supply-chain cooling protection across all transitive dependencies.
- Removed untrusted client `body.source` from `/check` and `/update`; package origin now resolves strictly from authoritative local profile manifests and host bundle metadata.
- Replaced full `process.env` inheritance in `createChildEnv` with a minimal allowlist of runtime/proxy variables.
- Added `--ignore-scripts` on `pnpm` CLI fallback installs and strict validation for `DSH_PROFILE` / `profileName` and install specs.
- Hardened registry URL validation (`normalizeRegistryUrl`, `isDisallowedHost`, `assertSafeHttpsUrl`) to enforce `https:`, reject embedded credentials, and block loopback/link-local/cloud metadata SSRF targets across manual redirects (`redirect: 'manual'`).
- Added atomic temporary-file writes (`writeFileAtomicSync`), package path containment checks in `inspectPackageDiskHealth`, and `x-dsh-updater: 1` + `application/json` verification on all POST routes.

## [0.2.6] - 2026-11-24

### Added
- Added native `sidebar.panellist.trailing` slot integration (`id: 'plugins'`, `priority: 10` non-colliding fallback priority) in `src/client.tsx` for DSH `0.2.3-alpha.1`, rendering the updatable plugin counter with accessible screen-reader descriptions across expanded and collapsed sidebar modes while preserving the DOM badge portal as an automatic fallback for `0.2.2.x` releases.
- Added live client-side `SyncedConfig` subscription (`bindSyncedConfig` via `apply(ctx, config)` and `ctx.config.resolveConfigByPackage`) so `registry` and `alwaysShowDetailButton` sync immediately at boot and on host config changes in DSH `0.2.3-alpha.1`.

### Changed
- Simplified the top compatibility notice in `README.md` and `README_zh.md` (`0.2.2-rc.1` ~ `0.2.3-alpha.1`).

## [0.2.5-exp.2] - 2026-11-19 (Experimental)

### Added
- Added DSH host version detection (`detectHostVersion`) and automatic upgrade detection in `/api/dsh-plugins-update/check-all` to trigger fresh update probes right after DSH upgrades.
- Added plugin health inspection (`inspectInstalledPluginsHealth`) detecting broken/missing entry files (`entry-missing`), host load errors (`bundle-error`), unavailable bundles (`bundle-unavailable`), and unregistered manifest packages (`unregistered-bundle`), plus the `/api/dsh-plugins-update/diagnose` endpoint.
- Added the `/api/dsh-plugins-update/rescue` endpoint supporting independent `update`, `reinstall` (repairing missing/corrupted disk files), and `uninstall` (safe removal blocking self-uninstall via `self-uninstall-blocked`), protected by per-profile locks and snapshot rollback.
- Added global client runtime crash sniffer & detail-page failure attribution (`window` `error` / `unhandledrejection`, click-window attribution, and blank/error-boundary detail page detection).
- Added three detail-page-independent rescue entrances: installed list row warning badges (`⚠️ Issue / Fix`, opening the Rescue Modal without entering potentially broken detail pages), a floating bottom-right upgrade/rescue banner, and the shared `RescueCenterPanel` (embedded in both `RegistrySettingsCard` and `PluginRescueModal`) with batch update support.
- Wrapped UI primitives (`SafeButton`, `SafeModal`, `SafeTag`) and slot entrypoints in `SafeErrorBoundary` with native HTML/CSS fallbacks so `dsh-plugins-update` stays resilient across future DSH UI changes.

## [0.2.5] - 2026-11-19

### Added
- Added `--watch` mode in `build.mjs` using `esbuild.context()` for live incremental rebuilds of `lib/index.js` and wrapped `lib/client.js`.
- Added `reconcile` flag on `/api/dsh-plugins-update/check-all` so post-dialog badge reconciliation never reuses a stale in-flight startup probe.
- Added `ResizeObserver` monitoring on the cached sidebar `Plugins` button for smooth collapsed/expanded badge repositioning.
- Added shared `PLUGIN_NAME`, `OFFICIAL_PACKAGE_PREFIX`, `isOfficialPackageName`, and `resolveRegistryUrl` helpers in `src/types.ts`.

### Changed
- Changed `fetchNpmLatest` to request abbreviated npm metadata (`Accept: application/vnd.npm.install-v1+json, application/json;q=0.9`), cutting registry payload sizes during background probes.
- Throttled the global `MutationObserver` (200ms trailing throttle + rAF, keeping attribute-driven dialog settlement immediate) and cached sidebar DOM/CSS state in `UpdateRemindersOverlay`.
- Pre-read profile `package.json` dependencies once per batch check in `listInstalledThirdPartyPackages` and eliminated redundant store persistence/notifications when values did not change.
- Aligned client/server timeouts (`15s` client check vs `12s` backend check; `300s` client update timeout) and made `build.mjs` invoke local `tsc` directly and fail fast on declaration errors.
- Removed unused unredacted `DoUpdateResult.output`, unused response/type fields (`registryUsed`, `registryLabel`, `fellBack`, `selfUpdate`, `description`, `pinnedCommit`), unused locale keys (`action.checkUpdate`, `action.updateTo`, `action.updateFailed`), and unused primitive declarations; deduplicated detail-page `<Modal>` JSX and backend child env/policy-retry helpers.
- Verified compatibility through DSH `0.2.5-rc.5` in `README.md` and `README_zh.md`.

### Fixed
- Fixed macOS double `Resources/resources/` path concatenation in `desktopCliCandidates()` and `pnpmCandidates()`.
- Fixed installed-list search/filtering accidentally pruning update badges for hidden plugins.
- Fixed `UpdaterActionButton` check/update race conditions by separating `checkAbortRef` / `updateAbortRef`, ignoring stale responses on plugin switches/unmounts, and avoiding aborting in-flight updates when navigating away.
- Fixed row badge `createPortal` calls missing the third `key` parameter, lockfile-less rollbacks falsely reporting `rollback: 'failed'`, settings card notice timer clashes, radio row click double-triggers, redundant re-scans on unchanged selections, and missing write/error checks in `addCustom`/`removeCustom`.
- Fixed live locale switching for backend `errorCode` messages in `UpdaterActionButton`, preserved `packageName` in `CHECK_PATH` error responses, and returned the slot disposer from `registerBundleConfig`.

## [0.2.4] - 2026-11-14

### Added
- Added GitHub spec fragment parsing (`#ref` branch/tag, 40-char commit SHA, and monorepo `&path:<subdir>`) in `parseGithubSource`, `fetchGithubPackageJson`, and `performUpdate`, checking the target path/ref and preserving `#ref` & `&path:<subdir>` while unpinning commit SHAs on update.
- Added `$DSH_HOME/dsh-runtimes/dsh-primary-runtime/dependencies/pnpm/bin/pnpm.mjs` runtime discovery to `pnpmCandidates()`.
- Added `BundleInfo.update` (`'registry' | 'git'`) typing and automatic `inFlightCheckAll` cache invalidation when `plugin-manager/changed` fires.
- Added automatic badge cache reconciliation (`runBatchCheck(false, true)`) when DSH's native `UpdateDialog` or `InstallDialog` settles (`[data-plugin-update="done"], [data-install-phase="done"]`, observed via `attributeFilter` and `childList`).

### Changed
- Updated `README.md` and `README_zh.md` compatibility notes, GitHub `#ref`/`&path:<subdir>` details, and native dialog reconciliation documentation for DSH `0.2.2-rc.1 ~ 0.2.2-rc.3`.

### Fixed
- Fixed `refreshAfterInstall` ordering so `hmr.reconcileProfile([])` runs before fallback `pluginPackages.refresh()`, and emitted `plugin-manager/changed` to both `ctx` and `ctx.root`.
- Fixed expanded sidebar `Plugins` badge horizontal alignment in DSH `0.2.2-rc.3` (`right: 10px` when no unpin button is present vs `right: 32px` when an unpin button exists, compensating for `.panelEntryWide .panelRow` `padding-right: 38px`).

## [0.2.3] - 2026-11-13

### Added
- Added the `alwaysShowDetailButton` configuration toggle (`始终在插件详情页显示「极速更新」按钮` / `Always show the Fast Update button on plugin detail pages`, defaulting to `false`), persisted via plugin config and synced to detail-page actions.
- Added a hard `pnpm exec tsc --noEmit` typecheck gate before build in `.github/workflows/ci.yml`.
- Added conditional best-effort `node_modules` offline alignment (`pnpm install --frozen-lockfile --prefer-offline --ignore-scripts`) during failure/verification rollback when the installed version drifted from the restored manifest.

### Changed
- Adopted native-first detail-page layering (Plan A): standard npm plugins on the official `npmjs` registry yield detail-page updates to DSH native by default, while GitHub-sourced plugins, `npmmirror`/custom registries, and explicit opt-in via `alwaysShowDetailButton` retain the single-step `⚡ Fast Update` channel.
- Upgraded `fetchGithubPackageJson` from sequential fallback to true `Promise.any` concurrent CDN racing (`cdn.jsdelivr.net` vs `raw.githubusercontent.com`), aborting slower requests immediately via shared `AbortController`.
- Unified `parseSemver`, `compareSemver`, and `versionGte` (including full prerelease precedence) in shared `src/types.ts` across frontend and backend.
- Disabled pnpm update-notifier, fund, and audit checks (`--config.update-notifier=false`, env flags) in child install/rollback processes.
- Updated `README.md` and `README_zh.md` with DSH `0.2.2-rc.1` native update notice, full plugin introduction, and local test version note (`0.2.2-rc.1`).

### Fixed
- Fixed missing `"可更新"` / `Update available` row badges in the installed plugin list: anchored badge portals into the plugin title row instead of `.bundleToggle`, prevented `hasNativeUpdateTag` from matching our own rendered badge, and ignored our own badge DOM mutations in `MutationObserver`.
- Fixed GitHub post-install verification race when an upstream repository bumps its version between check and install (`compareSemver(installedVersion, targetVersion) >= 0`), reporting the actual installed version.
- Reset detail-page action state immediately when switching `packageName`, cleared stale badge entries as soon as `clientVersion >= cachedVersion`, and surfaced `rollback: failed` status clearly in error notices.

## [0.2.2] - 2026-11-11

### Added
- Smart complementary integration with DSH 0.2.2 native plugin manager:
  - Exclusive full update support for GitHub-sourced plugins (which DSH native does not support).
  - Fast instant update option (`⚡ 极速更新` / `⚡ Fast Update`) on npm plugins to bypass pnpm release age policy (`minimumReleaseAge`) restrictions.
  - Native Tag deduplication in the installed plugin list: seamlessly yields to DSH native's update tags when present.

### Changed
- Replaced custom HTML buttons with native DSH primitives (`Button` from `@deepseek-ai/dsh-client-ui-primitives`).
- Eliminated redundant buttons on standard npm plugin detail pages when up to date or checking, avoiding UI clashes with DSH native version sections.

## [0.2.1] - 2026-11-03

### Added
- Proactive update reminders via `shell.overlay` and `/api/dsh-plugins-update/check-all`: displays a DSH-native `Tag` (`可更新` / `Update available`) next to the enable switch on installed third-party plugin rows and a total updatable count badge on the sidebar `Plugins` button.
- Persistent unapplied update reminders (`localStorage`) with startup probe deduplication: plugins already known to have a pending update skip redundant network requests on restart until updated or when the registry setting is changed.
- Dual-path backend package enumeration (`ctx.installer` with direct disk `package.json` / `node_modules` fallback) and exception-isolated DOM mounting for safe degradation across DSH updates.

### Changed
- Entering a plugin's detail page always performs a live version check to detect newer cross-version releases (e.g. skipping an earlier update and upgrading directly to the latest release), with automatic fallback to the cached update version on transient network timeouts.

## [0.2.0] - 2026-10-29

### Changed
- Simplified the updater to the core flow: check version, one update button, post-install verification.
- Removed the asynchronous job/progress/cancel system, progress panel, install log, update history and related UI.
- Removed the existing gear button and settings modal; the native `plugins.bundle.config` card is now the only settings surface.
- Update confirmation now uses DSH's native `Modal` and `Button` from `@deepseek-ai/dsh-client-ui-primitives`.
- Removed `auto` registry mode, registry probing and package-completeness checks.
- Kept npm official, npmmirror and custom registry list, plus optional fallback to npm official.
- GitHub support reduced to reading `package.json#version` from the default branch; no tag/commit tracking.
- Restored compact zh/en dictionaries through the DSH locale service; the update button and settings card follow the DSH language setting.\n- Kept the plugin display name fixed to `dsh-plugins-update` in both Chinese and English.

### Fixed
- Fixed the progress endpoint HTTP 400 caused by a GET route without `requestBody: 'buffered'`; the progress endpoint is now removed entirely.
- Fixed false update failures: a transport error is now reconciled against the installed version on disk.
- Fixed stale update prompts by removing the package-name-only check cache.
- Fixed the icon metadata by declaring it in `package.json`.

### Removed
- Progress percentage, install log tail, cancel update and async job state.
- GitHub tag pinning, commit-level detection, private repository tokens, proxy/ETag support.
- Rollback commit verification and update history persistence.
## [0.1.4] - 2026-10-29

### Added
- GitHub-aware updates: resolve the repository default branch, pin releases to matching `vX.Y.Z` tags, and detect commit-level updates even when `package.json` version did not change.
- Live update progress: asynchronous install jobs expose phase, rough percentage and an install-log tail; the UI shows a progress panel with a cancel button, and installs can be cancelled and rolled back.
- Post-install verification and automatic rollback: a snapshot of `package.json` + `pnpm-lock.yaml` is restored when an install fails, is cancelled, or fails version/commit verification.
- Configurable install timeout (`installTimeoutSeconds`, default 120s, 30-900) and `GITHUB_TOKEN`/`GH_TOKEN` support for private repositories (metadata reads + git credential env for installs).
- Retry/backoff, ETag caching and environment proxy support (`HTTPS_PROXY`/`HTTP_PROXY`/`NO_PROXY`) for all GitHub/npm metadata requests.
- Bilingual UI: zh/en dictionaries registered through the DSH locale service, live language switching in the updater button and registry settings card, and machine-readable API error codes localized by the client. Config schema descriptions are bilingual.

### Changed
- Registry completeness checks now read the resolved dependency set from `pnpm-lock.yaml` instead of only direct dependencies.
- Semver comparison now implements full prerelease precedence (alpha/beta/rc) and ignores build metadata.

### Fixed
- Client plugin now declares `locale` in its cordis `inject` list: without it `ctx.locale` was never available, so the UI silently stayed on the bundled Chinese dictionary even when DSH ran in English.
- Added `locale/en.json` / `locale/zh.json` and exported `./locale/*.json` so DSH's `readPluginMeta` can resolve the plugin page title/description in both languages.
- Post-install refresh now runs HMR inside `hmr.runExclusive()` (calling `reconcileProfile` bare always threw, making the refresh a silent no-op).
- GitHub version reads use the head commit SHA when available (immutable) and prefer fresh sources (`raw.githubusercontent`, API) over jsDelivr's 12h branch cache; unpinned installs are verified by commit identity first, so a stale cached version can no longer trigger a rollback of a correct update.
- A commit change with an older version is no longer offered as an update (prevents GitHub downgrades).
- pnpm's 24h `minimumReleaseAge` policy: an explicitly selected target version is retried once with `--config.minimum-release-age=0` when pnpm refuses it (policy still applies to everything else).
- GitHub credentials (token + git `insteadOf` rewrite) are now passed only to GitHub-origin installs; npm install children no longer inherit them. Proxy CONNECT requests send `Proxy-Authorization` for credentials in the proxy URL.
- Tag lookup falls back to direct git-ref queries (repos with more than 100 tags), rollback verifies the restored disk version, cancel is honoured after verification, and GitHub API reads abort/close cleanly instead of hanging.
- Cancelled updates keep their rollback result: a failed rollback is shown instead of only "update cancelled". Check requests use a longer timeout with a check-specific localized message; the English UI no longer falls back to the server's Chinese registry label, and blank custom-registry names are no longer persisted in the UI language.

## [0.1.3] - 2026-10-27

### Fixed
- Hide the update entry and reject update requests for official DSH plugins (`pkg.official`, `@deepseek-ai/*`); official bundles are upgraded through DSH's own update button.
- Validate `packageName` and `targetVersion` in the check/update APIs instead of trusting request bodies.
- Launch the DSH CLI through Electron in Node mode (`cli.js`) without a shell; the pnpm fallback is guarded and only accepts shell-safe characters. Removed the hard-coded `D:\dsh` / `C:\dsh` install paths and the hard-coded desktop profile assumption.
- Serialize installs per profile: a second update started while one is running now fails fast instead of racing on the same `node_modules`.
- Self-update responses are sent before the Host refreshes the plugin list; the UI now asks for a full DSH restart instead of a window reload.
- Failed version checks now report `ok: false` ("检查失败") instead of being shown as "已是最新", and failures are no longer cached.
- Use the Host plugin dependency spec (`pluginManager.listBundles().source`) for origin detection; the client-side `subject.pkg.source` assumption (never provided to detail slots) is gone.

## [0.1.2] - 2026-10-26

### Added
- Added registry selection settings (`RegistrySettingsCard`) integrated into DSH bundle configuration (`plugins.bundle.config`) and directly accessible via a quick-settings button (`⚙️`) beside the updater button.
- Added support for custom registries: users can freely add, switch to, and remove custom npm registries.
- Added pre-configured official npm registry (`https://registry.npmjs.org/`) and DSH domestic mirror (`https://registry.npmmirror.com/`) options with detailed in-app guidance.
- Added smart package presence validation in auto-selection mode: validates that all required versions exist on the mirror before proceeding, seamlessly switching to the official registry if any package is lagging or missing.
- Added automated fallback to the official registry if an installation fails on domestic or custom registries (e.g. `ERR_PNPM_NO_MATCHING_VERSION`).

### Fixed
- Fixed update failure on other plugins (e.g. `dsh-context`) caused by hardcoded `--registry=https://registry.npmmirror.com/` resolving un-synced dependencies across shared profile `package.json`.
- Fixed version check query race where fast-responding mirrors could return outdated versions over the official registry.

## [0.1.1] - 2026-10-25

### Fixed
- Fixed package origin resolution (`resolvePackageOrigin`) misidentifying npm-installed plugins that contain a `repository` field in `package.json` as GitHub-installed packages.
- Replaced `pnpm update` with `pnpm add <pkg>@<version>` in `runUpdateCommand` so updates across `0.x` minor versions and GitHub specs actually take effect on disk.
- Added post-update on-disk version verification (`readInstalledVersion`) to prevent false-positive success notifications and triggered runtime package refresh events (`pluginPackages.refresh`, `hmr.reconcileProfile`, `plugin-manager/changed`).

## [0.1.0] - 2026-10-22

### Added
- Initial public release of `dsh-plugins-update`.
- Integrated with DeepSeek Harness desktop via `plugins.detail.actions` extension slot.
- Automatic version detection by querying npm registry/mirrors.
- Dynamic action button rendering in plugin detail headers (`⬆️ Update to vX.X.X`, `✓ Up to date`, `Updating...`).
- Backend update execution service invoking local profile pnpm/dsh environment with zero system pollution.
