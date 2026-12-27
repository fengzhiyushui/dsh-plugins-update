import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import * as React from 'react';
import * as jsxRuntime from 'react/jsx-runtime';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadBundledModule, createStrictCordis4Context } from './_loader.mjs';

const locales = await loadBundledModule(resolve('src/locales.ts'));
const clientBundleCode = readFileSync(resolve('lib/client.js'), 'utf8');

function createStorageMock(initial = {}) {
  const store = new Map(Object.entries(initial));
  return {
    getItem: key => (store.has(key) ? store.get(key) : null),
    setItem: (key, val) => store.set(key, String(val)),
    removeItem: key => store.delete(key),
    _map: store
  };
}

function loadBuiltClient({ localStorageInit = {}, sessionStorageInit = {}, fetchImpl } = {}) {
  const localStorage = createStorageMock(localStorageInit);
  const sessionStorage = createStorageMock(sessionStorageInit);
  let loadedModule = null;
  const timers = [];

  const sandboxWindow = {
    localStorage,
    sessionStorage,
    setTimeout(fn, ms) {
      const id = timers.length + 1;
      timers.push({ id, fn, ms, cleared: false });
      return id;
    },
    clearTimeout(id) {
      const item = timers.find(t => t.id === id);
      if (item) item.cleared = true;
    },
    addEventListener() {},
    removeEventListener() {},
    __ModuleLoader__: {
      load({ id, factory }) {
        const hostRequire = mod => {
          if (mod === 'react') return React;
          if (mod === 'react-dom') return { createPortal: node => node };
          if (mod === 'react/jsx-runtime') return jsxRuntime;
          throw new Error(`Unexpected client require: ${mod}`);
        };
        loadedModule = { id, exports: factory(hostRequire) };
      }
    }
  };

  const sandboxDocument = {
    querySelectorAll: () => [],
    querySelector: () => null,
    createElement: tag => ({
      tagName: String(tag).toUpperCase(),
      style: { cssText: '' },
      children: [],
      attributes: new Map(),
      setAttribute(k, v) {
        this.attributes.set(k, v);
      },
      getAttribute(k) {
        return this.attributes.get(k) ?? null;
      },
      appendChild(child) {
        this.children.push(child);
      },
      remove() {}
    }),
    body: {}
  };

  const context = vm.createContext({
    window: sandboxWindow,
    document: sandboxDocument,
    fetch: fetchImpl ?? (async () => new Response('{}', { status: 200 })),
    AbortController,
    URL,
    console,
    React,
    setTimeout: sandboxWindow.setTimeout,
    clearTimeout: sandboxWindow.clearTimeout
  });

  vm.runInContext(clientBundleCode, context);
  assert.ok(loadedModule, 'Built lib/client.js must call window.__ModuleLoader__.load');
  return {
    module: loadedModule.exports,
    localStorage,
    sessionStorage,
    sandboxWindow
  };
}

test('Locale dictionaries zh and en have identical key coverage', () => {
  const zhKeys = Object.keys(locales.zh).sort();
  const enKeys = Object.keys(locales.en).sort();
  assert.deepEqual(enKeys, zhKeys);
  for (const key of zhKeys) {
    assert.ok(locales.zh[key].trim().length > 0, `Empty zh message for ${key}`);
    assert.ok(locales.en[key].trim().length > 0, `Empty en message for ${key}`);
  }
});

test('Built lib/client.js integrates cleanly with Cordis 4 slots, sidebar badge, and settings summary guard', () => {
  const { module } = loadBuiltClient({
    localStorageInit: {
      'dsh-plugins-update:updatable-v1': JSON.stringify({
        'dsh-context': '0.100.0',
        'plugin-two': '2.1.0'
      })
    }
  });

  assert.equal(module.name, 'dsh-plugins-update');
  assert.deepEqual(Array.from(module.inject), ['slots']);

  const slotEntries = [];
  const slotsService = {
    inject(slotName, factory) {
      factory();
      return () => {};
    },
    register(opts, render) {
      slotEntries.push({ opts, render });
      return () => {};
    },
    entriesOfSlot: () => []
  };

  const formMock = {
    getSnapshot: () => ({
      writable: true,
      value: {
        registry: 'https://npm.internal.corp/',
        customRegistries: [
          { name: 'Corp Registry', url: 'https://npm.internal.corp/' },
          { name: 'Public Mirror', url: 'https://mirrors.example.com/npm/', allowPublicFallback: true }
        ],
        fallbackToOfficial: true,
        alwaysShowDetailButton: false
      }
    }),
    subscribe: () => () => {},
    set: async () => true
  };

  const { ctx } = createStrictCordis4Context({
    services: {
      slots: slotsService,
      configForms: { get: () => formMock }
    }
  });

  module.apply(ctx);

  const sidebarReg = slotEntries.find(e => e.opts.name === 'sidebar.panellist.trailing');
  assert.ok(sidebarReg, 'Expected sidebar.panellist.trailing registration');
  const sidebarHtml = renderToStaticMarkup(sidebarReg.render({ wide: true }));
  assert.match(sidebarHtml, /2 个插件可更新/);
  assert.match(sidebarHtml, />2</);

  const bundleConfigReg = slotEntries.find(e => e.opts.name === 'plugins.bundle.config');
  assert.ok(bundleConfigReg, 'Expected plugins.bundle.config registration');
  assert.equal(bundleConfigReg.render({ view: 'summary' }), null);

  const settingsHtml = renderToStaticMarkup(bundleConfigReg.render({ view: 'page' }));
  assert.match(settingsHtml, /Corp Registry/);
  assert.match(settingsHtml, /Public Mirror/);
  assert.match(settingsHtml, /已允许官方源回退/);
  assert.match(settingsHtml, /更新行为/);

  // Built client must use DSH 0.4.0 real theme tokens instead of removed legacy variables.
  for (const legacyToken of [
    '--dsw-alias-bg-elevated',
    '--dsw-alias-bg-subtle',
    '--dsw-alias-primary',
    '--dsw-alias-danger'
  ]) {
    assert.equal(clientBundleCode.includes(legacyToken), false, `Removed legacy token still present: ${legacyToken}`);
  }

  // First-frame GitHub plugin recognition even when 0.4.0 subject.pkg omits `source`.
  const { module: ghModule } = loadBuiltClient({
    localStorageInit: {
      'dsh-plugins-update:github-v1': JSON.stringify(['my-gh-plugin'])
    }
  });
  const ghSlots = [];
  const ghSlotsSvc = {
    inject: (_n, f) => {
      f();
      return () => {};
    },
    register: (opts, render) => {
      ghSlots.push({ opts, render });
      return () => {};
    },
    entriesOfSlot: () => []
  };
  const { ctx: ghCtx } = createStrictCordis4Context({ services: { slots: ghSlotsSvc } });
  ghModule.apply(ghCtx);
  const actionReg = ghSlots.find(e => e.opts.name === 'plugins.detail.actions');
  assert.ok(actionReg);
  const ghHtml = renderToStaticMarkup(
    actionReg.render({
      subject: {
        kind: 'bundle',
        pkg: { name: 'my-gh-plugin', version: '1.0.0', installed: true, official: false }
      }
    })
  );
  assert.match(ghHtml, /检查中/);
});

test('Client runBatchCheck offline error warning, same-session downgrade clear, and 0.4.0 DOM sync', async () => {
  const warnings = [];
  let fetchStep = 'offline';
  let capturedEffects = [];
  let renderedOverlayTree = null;

  const hooksReact = {
    ...React,
    useState: init => [typeof init === 'function' ? init() : init, () => {}],
    useEffect: fn => {
      capturedEffects.push(fn);
    },
    useCallback: fn => fn,
    useRef: cur => ({ current: cur }),
    useId: () => 'id-1'
  };

  function makeFakeElement(tag, attrs = {}, children = []) {
    const attrMap = new Map(Object.entries(attrs));
    const el = {
      tagName: tag.toUpperCase(),
      style: { cssText: '' },
      children: [...children],
      parentElement: null,
      attributes: attrMap,
      isConnected: true,
      clientWidth: 180,
      textContent: '',
      setAttribute(k, v) {
        attrMap.set(k, v);
      },
      getAttribute(k) {
        return attrMap.get(k) ?? null;
      },
      removeAttribute(k) {
        attrMap.delete(k);
      },
      hasAttribute(k) {
        return attrMap.has(k);
      },
      appendChild(child) {
        child.parentElement = el;
        el.children.push(child);
        return child;
      },
      insertBefore(child, ref) {
        child.parentElement = el;
        const idx = el.children.indexOf(ref);
        if (idx >= 0) el.children.splice(idx, 0, child);
        else el.children.push(child);
        return child;
      },
      remove() {
        if (el.parentElement) {
          const i = el.parentElement.children.indexOf(el);
          if (i >= 0) el.parentElement.children.splice(i, 1);
        }
      },
      closest: () => null,
      querySelectorAll(sel) {
        const out = [];
        const walk = node => {
          for (const c of node.children || []) {
            if (matchesSelector(c, sel)) out.push(c);
            walk(c);
          }
        };
        walk(el);
        return out;
      },
      querySelector(sel) {
        return el.querySelectorAll(sel)[0] ?? null;
      }
    };
    for (const c of el.children) c.parentElement = el;
    return el;
  }

  function matchesSelector(el, sel) {
    return sel.split(',').some(part => {
      const s = part.trim();
      if (s === '[data-plugin-package]') return el.hasAttribute('data-plugin-package');
      if (s === '[role="img"][aria-label]') return el.getAttribute('role') === 'img' && el.hasAttribute('aria-label');
      if (s === 'button > svg') return false;
      if (s === '[role="switch"]') return el.getAttribute('role') === 'switch';
      if (s === 'button:not([role="switch"])') return el.tagName === 'BUTTON' && el.getAttribute('role') !== 'switch';
      if (s === 'button[data-dsh-updater-orig-pad]') {
        return el.tagName === 'BUTTON' && el.hasAttribute('data-dsh-updater-orig-pad');
      }
      if (s.startsWith('span[data-dsh-updater-row-badge=')) {
        const m = s.match(/="([^"]*)"/);
        return el.tagName === 'SPAN' && (!m || el.getAttribute('data-dsh-updater-row-badge') === m[1]);
      }
      if (s === '[data-dsw-tag], [data-tone], span') {
        return el.tagName === 'SPAN' || el.hasAttribute('data-dsw-tag') || el.hasAttribute('data-tone');
      }
      return false;
    });
  }

  const modernNativeCard = makeFakeElement('div', { 'data-plugin-package': 'dsh-context' }, [
    makeFakeElement('button', { type: 'button' }, [
      makeFakeElement('span', { role: 'img', 'aria-label': '可更新' })
    ])
  ]);
  const modernPluginUpdateCard = makeFakeElement('div', { 'data-plugin-package': 'third-party-two' }, [
    makeFakeElement('button', { type: 'button' }, [])
  ]);

  const timers = [];
  const localStorage = createStorageMock({
    'dsh-plugins-update:updatable-v1': JSON.stringify({ 'dsh-context': '0.100.0', 'third-party-two': '2.0.0' })
  });
  const sessionStorage = createStorageMock({
    'dsh-plugins-update:updated-in-session-v1': JSON.stringify({ 'dsh-context': '0.100.0' })
  });

  let loadedExports = null;
  const fakeWindow = {
    localStorage,
    sessionStorage,
    getComputedStyle: () => ({ position: 'relative' }),
    setTimeout(fn, ms) {
      const entry = { fn, ms, cleared: false };
      timers.push(entry);
      return entry;
    },
    clearTimeout(entry) {
      if (entry) entry.cleared = true;
    },
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    addEventListener() {},
    removeEventListener() {},
    __ModuleLoader__: {
      load({ factory }) {
        loadedExports = factory(mod => {
          if (mod === 'react') return hooksReact;
          if (mod === 'react-dom') return { createPortal: (node, host, key) => ({ node, host, key }) };
          if (mod === 'react/jsx-runtime') return jsxRuntime;
          throw new Error(`Unexpected module: ${mod}`);
        });
      }
    }
  };

  class FakeMutationObserver {
    constructor(cb) {
      FakeMutationObserver.lastCallback = cb;
    }
    observe() {}
    disconnect() {}
  }

  const fakePanelEl = makeFakeElement('section', { 'data-plugin-panel': '' });
  const fakeDocument = {
    querySelectorAll(sel) {
      if (sel === '[data-plugin-package]') return [modernNativeCard, modernPluginUpdateCard];
      return [];
    },
    querySelector(sel) {
      if (sel === '[data-plugin-panel]') return fakePanelEl;
      return null;
    },
    createElement: tag => makeFakeElement(tag),
    body: makeFakeElement('body')
  };

  const ctx = vm.createContext({
    window: fakeWindow,
    document: fakeDocument,
    Element: Object,
    MutationObserver: FakeMutationObserver,
    AbortController,
    URL,
    React: hooksReact,
    fetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      if (fetchStep === 'offline') {
        throw new Error('offline https://user:supersecret@example.com');
      }
      if (fetchStep === 'downgraded') {
        assert.equal(body.force, true);
        return new Response(
          JSON.stringify({
            ok: true,
            updatable: { 'dsh-context': '0.100.0', 'third-party-two': '2.0.0' },
            registry: 'https://registry.npmjs.org/'
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ ok: true, updatable: {}, registry: 'https://registry.npmjs.org/' }), {
        status: 200
      });
    },
    console: {
      warn: (...args) => warnings.push(args.join(' '))
    }
  });

  vm.runInContext(clientBundleCode, ctx);
  assert.ok(loadedExports);

  const slotRegs = [];
  const slotsMock = {
    inject: (_name, fn) => {
      fn();
      return () => {};
    },
    register: (opts, render) => {
      slotRegs.push({ opts, render });
      return () => {};
    },
    entriesOfSlot: () => []
  };

  const { ctx: cordisCtx } = createStrictCordis4Context({ services: { slots: slotsMock } });
  loadedExports.apply(cordisCtx);

  const overlay = slotRegs.find(r => r.opts.name === 'shell.overlay');
  assert.ok(overlay);

  // Trigger overlay component function cleanly to register startup timer & run syncDomTargets
  const boundaryEl = overlay.render({});
  const overlayEl = boundaryEl.props.children;
  renderedOverlayTree = overlayEl.type(overlayEl.props);
  assert.ok(renderedOverlayTree !== undefined);
  for (const eff of capturedEffects) {
    try {
      eff();
    } catch {}
  }

  // 1. Native 0.4.0 [role="img"][aria-label="可更新"] deduplicates row badge on dsh-context, while third-party-two gets mounted dot host + safe right padding!
  assert.equal(modernNativeCard.children.some(c => c.getAttribute?.('data-dsh-updater-row-badge')), false);
  const dotHost = modernPluginUpdateCard.children.find(c => c.getAttribute?.('data-dsh-updater-row-badge') === 'third-party-two');
  assert.ok(dotHost, 'Expected 0.4.0 div[data-plugin-package] row badge host to mount cleanly');
  const rowBtn = modernPluginUpdateCard.children.find(c => c.tagName === 'BUTTON');
  assert.equal(rowBtn.style.paddingInlineEnd, '20px');

  // 2. Execute 600ms startup batch check under offline failure -> logs redacted warning & preserves localStorage cache
  const startupTimer = timers.find(t => t.ms === 600 && !t.cleared);
  assert.ok(startupTimer);
  startupTimer.fn();
  await new Promise(r => setTimeout(r, 30));

  assert.ok(warnings.some(w => w.includes('Batch update check failed')));
  assert.equal(warnings.some(w => w.includes('supersecret')), false);
  const persistedOffline = JSON.parse(localStorage.getItem('dsh-plugins-update:updatable-v1'));
  assert.equal(persistedOffline['dsh-context'], '0.100.0');

  // 3. After same-session downgrade, official Refresh transition ([data-plugin-panel][aria-busy] true -> null)
  //    triggers force check, clears stale session suppression, and keeps dsh-context updatable!
  fetchStep = 'downgraded';
  let syncedRafCb = null;
  fakeWindow.requestAnimationFrame = cb => {
    syncedRafCb = cb;
    return 1;
  };
  fakePanelEl.setAttribute('aria-busy', 'true');
  FakeMutationObserver.lastCallback([{ type: 'attributes', target: fakePanelEl, addedNodes: [], removedNodes: [] }]);
  syncedRafCb?.();
  fakePanelEl.attributes.delete('aria-busy');
  FakeMutationObserver.lastCallback([{ type: 'attributes', target: fakePanelEl, addedNodes: [], removedNodes: [] }]);
  syncedRafCb?.();

  const forceTimer = timers.find(t => t.ms === 150 && !t.cleared);
  assert.ok(forceTimer, 'Expected native refresh settle to schedule force check');
  forceTimer.fn();
  await new Promise(r => setTimeout(r, 30));

  const sessionMap = JSON.parse(sessionStorage.getItem('dsh-plugins-update:updated-in-session-v1') || '{}');
  assert.equal(Object.prototype.hasOwnProperty.call(sessionMap, 'dsh-context'), false);
});
