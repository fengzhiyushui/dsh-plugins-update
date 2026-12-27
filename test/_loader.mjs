import * as esbuild from 'esbuild';
import { pathToFileURL } from 'node:url';

/** Bundle an internal TypeScript entry module in memory for zero-side-effect unit testing. */
export async function loadBundledModule(entryPath) {
  const result = await esbuild.build({
    entryPoints: [entryPath],
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    write: false,
    external: ['node:*', '@deepseek-ai/*']
  });
  const code = result.outputFiles[0].text;
  const dataUrl = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
  return import(dataUrl);
}

/** Create a strict Cordis 4 Context Proxy (with inject = []) that throws on un-injected property reads like ctx.root. */
export function createStrictCordis4Context({ services = {}, logs = [], baseProfileContext } = {}) {
  const registeredServices = new Map(Object.entries(services));
  if (baseProfileContext && !registeredServices.has('profileContext')) {
    registeredServices.set('profileContext', baseProfileContext);
  }
  const eventListeners = new Map();
  const disposers = [];
  const injectCallbacks = [];

  const loggerFn = () => ({
    warn: msg => logs.push({ level: 'warn', message: String(msg) }),
    info: msg => logs.push({ level: 'info', message: String(msg) }),
    error: msg => logs.push({ level: 'error', message: String(msg) }),
    debug: msg => logs.push({ level: 'debug', message: String(msg) })
  });
  loggerFn.warn = msg => logs.push({ level: 'warn', message: String(msg) });
  loggerFn.info = msg => logs.push({ level: 'info', message: String(msg) });
  loggerFn.error = msg => logs.push({ level: 'error', message: String(msg) });

  const allowedBuiltins = new Set([
    'get',
    'inject',
    'effect',
    'on',
    'emit',
    'logger',
    'then',
    'constructor',
    'valueOf',
    'toString'
  ]);

  let proxyCtx;
  const baseTarget = {
    get(name) {
      return registeredServices.get(name);
    },
    inject(deps, callback) {
      injectCallbacks.push({ deps, callback });
      if (deps.every(d => registeredServices.has(d))) {
        callback(proxyCtx);
      }
      return () => {};
    },
    effect(fn) {
      const dispose = fn?.();
      if (typeof dispose === 'function') disposers.push(dispose);
      return dispose ?? (() => {});
    },
    on(event, handler) {
      const list = eventListeners.get(event) ?? [];
      list.push(handler);
      eventListeners.set(event, list);
      return () => {
        const cur = eventListeners.get(event) ?? [];
        const idx = cur.indexOf(handler);
        if (idx >= 0) cur.splice(idx, 1);
      };
    },
    emit(event, ...args) {
      const list = eventListeners.get(event) ?? [];
      for (const fn of [...list]) fn(...args);
    },
    logger: loggerFn
  };

  proxyCtx = new Proxy(baseTarget, {
    get(target, prop, receiver) {
      if (typeof prop === 'symbol') return Reflect.get(target, prop, receiver);
      if (allowedBuiltins.has(prop)) return Reflect.get(target, prop, receiver);
      // Mirror Cordis 4 ReflectService error for un-injected properties such as ctx.root or ctx.connection.
      throw new Error(`cannot get property "${String(prop)}" without inject`);
    }
  });

  return {
    ctx: proxyCtx,
    provideService(name, svc) {
      registeredServices.set(name, svc);
      for (const sub of [...injectCallbacks]) {
        if (sub.deps.includes(name) && sub.deps.every(d => registeredServices.has(d))) {
          sub.callback(proxyCtx);
        }
      }
    },
    disposeAll() {
      for (const d of [...disposers].reverse()) d();
    },
    resolveDirUrl: p => pathToFileURL(p).href
  };
}
