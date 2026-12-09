import { createRequire, type LoadHookContext } from 'node:module'
import path from 'node:path'
import url from 'node:url'
import type { Dict } from '@deepseek-ai/cosmokit'

/** Node internal module format names handled by loader hooks. */
export type ModuleFormat = 'builtin' | 'commonjs' | 'json' | 'module' | 'wasm'
/** Source payload accepted by Node internal module load hooks. */
export type ModuleSource = string | ArrayBuffer

/** Result returned by a Node internal resolve hook. */
export interface ResolveResult {
  format: ModuleFormat
  url: string
}

/** Result returned by a Node internal load hook. */
export interface LoadResult {
  format: ModuleFormat
  source?: ModuleSource
}

type LoadCacheData = ModuleJob // | Function

/** @see https://github.com/nodejs/node/blob/main/lib/internal/modules/esm/module_map.js */
interface LoadCache extends Omit<Map<string, Dict<LoadCacheData>>, 'get' | 'set' | 'has'> {
  get(url: string, type?: string): LoadCacheData | undefined
  set(url: string, type?: string, job?: LoadCacheData): this
  has(url: string, type?: string): boolean
}

/** Minimal Node internal ModuleWrap surface used by HMR helpers. */
export interface ModuleWrap {
  url: string
  getNamespace(): any
}

/** @see https://github.com/nodejs/node/blob/main/lib/internal/modules/esm/module_job.js */
export interface ModuleJob {
  url: string
  loader: ModuleLoader
  module?: ModuleWrap
  importAttributes: ImportAttributes
  linked: Promise<ModuleJob[]>
  instantiate(): Promise<void>
  run(): Promise<{ module: ModuleWrap }>
}

/**
 * Node 22/23 ModuleLoader interface.
 *
 * Key methods:
 * - getModuleJobForImport(specifier, parentURL, importAttributes)
 * - resolve(specifier, parentURL, importAttributes) → Promise<ResolveResult>
 * - resolveSync(specifier, parentURL, importAttributes) → ResolveResult
 */
export interface ModuleLoaderV1 {
  version: 'v1'
  loadCache: LoadCache
  import(specifier: string, parentURL: string, importAttributes: ImportAttributes): Promise<any>
  register(specifier: string | URL, parentURL?: string | URL, data?: any, transferList?: any[]): void
  getModuleJobForImport(specifier: string, parentURL: string, importAttributes: ImportAttributes): Promise<ModuleJob>
  resolve(specifier: string, parentURL: string, importAttributes: ImportAttributes): Promise<ResolveResult>
  resolveSync(specifier: string, parentURL: string, importAttributes: ImportAttributes): ResolveResult
  load(specifier: string, context: Pick<LoadHookContext, 'format' | 'importAttributes'>): Promise<LoadResult>
}

/** Node 24+ module request object. */
export interface ModuleRequest {
  specifier: string
  attributes?: ImportAttributes
  phase?: ModulePhase
}

/** @see https://github.com/nodejs/node/blob/main/src/module_wrap.h */
export const enum ModulePhase {
  Source = 1,
  Evaluation = 2,
}

/** Opaque Node internal module request type marker. */
export type ModuleRequestType = unknown // internal symbols

/**
 * Node 24+ ModuleLoader interface.
 *
 * Breaking changes from v1:
 * - getModuleJobForImport removed → getOrCreateModuleJob(parentURL, request, requestType)
 * - resolve removed (became private #resolve) → resolveSync(parentURL, request)
 * - Parameter order reversed for resolveSync, request object { specifier, attributes }
 * - LoadCache became typed Map<url, { [type]: ModuleJob }> with delete only setting undefined
 */
export interface ModuleLoaderV2 {
  version: 'v2'
  loadCache: LoadCache
  import(specifier: string, parentURL: string, importAttributes: ImportAttributes, phase?: ModulePhase, isEntryPoint?: boolean): Promise<any>
  register(specifier: string | URL, parentURL?: string | URL, data?: any, transferList?: any[], isInternal?: boolean): void
  getOrCreateModuleJob(parentURL: string, request: ModuleRequest, requestType?: ModuleRequestType): Promise<ModuleJob>
  resolveSync(parentURL: string, request: ModuleRequest): ResolveResult
  load(url: string, context: Pick<LoadHookContext, 'format' | 'importAttributes'>): Promise<LoadResult>
}

/** Supported Node internal ESM loader shapes. */
export type ModuleLoader = ModuleLoaderV1 | ModuleLoaderV2

/** Helpers for locating the current Node internal module loader. */
export namespace ModuleLoader {
  let _cachedLoader: ModuleLoader | undefined

  function requireInternal(id: string): any {
    const require = createRequire(import.meta.url)
    if (process.execArgv.includes('--expose-internals')) {
      try {
        return require(id)
      } catch {}
    }
    try {
      return require('node-addon-require-builtin').requireBuiltin(id)
    } catch {}
  }

  interface BunGlobal {
    resolveSync(specifier: string, parent: string): string
  }

  function getBunGlobal(): BunGlobal | undefined {
    const candidate = (globalThis as { Bun?: Partial<BunGlobal> }).Bun
    return typeof candidate?.resolveSync === 'function' ? candidate as BunGlobal : undefined
  }

  function inferBunModuleFormat(resolvedPath: string): ModuleFormat {
    if (resolvedPath.startsWith('node:') || resolvedPath.startsWith('bun:')) return 'builtin'
    if (resolvedPath.endsWith('.json')) return 'json'
    if (resolvedPath.endsWith('.wasm')) return 'wasm'
    if (resolvedPath.endsWith('.cjs')) return 'commonjs'
    return 'module'
  }

  function toParentDir(parentURL: string | undefined): string {
    if (!parentURL) return process.cwd()
    const filePath = parentURL.startsWith('file:') ? url.fileURLToPath(parentURL) : parentURL
    return path.dirname(filePath)
  }

  /**
   * Create a ModuleLoaderV2-compatible shim backed by Bun's synchronous resolver and native `import()`.
   * `loadCache` is intentionally omitted because Bun does not expose a Node V8 ESM load cache.
   */
  function createBunModuleLoader(bun: BunGlobal): ModuleLoaderV2 {
    const loader = {
      version: 'v2' as const,
      loadCache: undefined as unknown as LoadCache,
      resolveSync(parentURL: string, request: ModuleRequest): ResolveResult {
        const specifier = request.specifier
        if (specifier.startsWith('node:') || specifier.startsWith('bun:')) {
          return { url: specifier, format: 'builtin' }
        }
        if (specifier.startsWith('file:')) {
          const filePath = url.fileURLToPath(specifier)
          return { url: specifier, format: inferBunModuleFormat(filePath) }
        }
        const resolved = bun.resolveSync(specifier, toParentDir(parentURL))
        if (resolved.startsWith('node:') || resolved.startsWith('bun:')) {
          return { url: resolved, format: 'builtin' }
        }
        return {
          url: url.pathToFileURL(resolved).href,
          format: inferBunModuleFormat(resolved),
        }
      },
      async import(specifier: string, parentURL: string, importAttributes: ImportAttributes): Promise<any> {
        const resolved = this.resolveSync(parentURL, { specifier, attributes: importAttributes })
        return await import(/* @vite-ignore */ resolved.url)
      },
      async getOrCreateModuleJob(): Promise<ModuleJob> {
        throw new Error('getOrCreateModuleJob is not supported under Bun')
      },
      register(): void {},
      async load(): Promise<LoadResult> {
        throw new Error('load is not supported under Bun')
      },
    }
    return loader
  }

  /**
   * Locate and classify the running Node internal module loader.
   *
   * The shape is decided by which module-job API the loader owns, never by the
   * Node version: v2 landed in 24.12.0, so a major-version test mistags every
   * 24.0–24.11.1 loader as v2 and makes consumers call `resolveSync` with
   * reversed parameters. Arity is not usable either — `resolveSync` reports 2
   * under both shapes. A loader owning neither API is left unclassified rather
   * than guessed, so consumers take their documented no-internals path.
   * @returns the classified loader, or `undefined` when none is reachable or its shape is unknown.
   */
  export function fromInternal(): ModuleLoader | undefined {
    if (_cachedLoader) return _cachedLoader
    const bun = getBunGlobal()
    if (bun) return _cachedLoader = createBunModuleLoader(bun)
    const [major] = process.versions.node.split('.').map(Number)
    if (major < 22) return

    const raw = requireInternal('internal/modules/esm/loader')?.getOrInitializeCascadedLoader()
    if (!raw) return
    const version = typeof raw.getOrCreateModuleJob === 'function'
      ? 'v2'
      : typeof raw.getModuleJobForImport === 'function' ? 'v1' : undefined
    if (!version) return
    return _cachedLoader = Object.assign(raw, { version })
  }
}
