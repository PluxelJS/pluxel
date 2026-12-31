import type { CatalogOptions, CommandOptions, DepFieldOptions, DepType } from './types'
import { existsSync, statSync } from 'node:fs'
import { createRequire, registerHooks } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, resolve } from 'pathe'
import { CLI_DEP_FIELD_ALIASES, DEFAULT_CATALOG_OPTIONS, DEPS_FIELDS, PACKAGE_MANAGERS } from './constants'
import { detectWorkspaceRoot } from './io'
import { cloneDeep, detectPackageManager, getCwd, isObject } from './utils'
import { mergeDeep } from './utils/merge-deep'

const CONFIG_FILENAME = 'pncat.config.ts'
const RELATIVE_EXTENSIONS = ['', '.ts', '.mts', '.cts', '.js', '.mjs', '.cjs'] as const
const INDEX_FILES = ['index.ts', 'index.mts', 'index.js', 'index.mjs'] as const

let configLoadSeq = 0
let cachedNativeImport: ((specifier: string) => Promise<Record<string, unknown>>) | undefined

// Obtain Node's native dynamic import outside Vite/Vitest SSR transforms so
// registerHooks handles config aliasing, extensionless TS imports, and cache busting everywhere.
function getNativeImport(): (specifier: string) => Promise<Record<string, unknown>> {
  if (cachedNativeImport)
    return cachedNativeImport

  const syntheticId = 'pncat:native-import'
  const syntheticUrl = new URL('__pncat_native_import__.mjs', import.meta.url).href
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === syntheticId)
        return { url: syntheticUrl, format: 'module', shortCircuit: true }
      return nextResolve(specifier, context)
    },
    load(url, context, nextLoad) {
      if (url === syntheticUrl) {
        return {
          format: 'module',
          source: 'export const nativeImport = (specifier) => import(specifier)',
          shortCircuit: true,
        }
      }
      return nextLoad(url, context)
    },
  })

  try {
    const mod = createRequire(import.meta.url)(syntheticId) as {
      nativeImport: (specifier: string) => Promise<Record<string, unknown>>
    }
    cachedNativeImport = mod.nativeImport
    return cachedNativeImport
  }
  finally {
    hooks.deregister()
  }
}

function findConfigFile(cwd: string, rootOnly: boolean): string | undefined {
  let dir = cwd
  while (true) {
    const candidate = resolve(dir, CONFIG_FILENAME)
    if (existsSync(candidate))
      return candidate
    if (rootOnly)
      return undefined
    const parent = dirname(dir)
    if (parent === dir)
      return undefined
    dir = parent
  }
}

function isFileSync(path: string): boolean {
  try {
    return statSync(path).isFile()
  }
  catch {
    return false
  }
}

function resolveRelativeFile(basePath: string): string | undefined {
  for (const ext of RELATIVE_EXTENSIONS) {
    const candidate = `${basePath}${ext}`
    if (isFileSync(candidate))
      return candidate
  }
  for (const indexFile of INDEX_FILES) {
    const candidate = resolve(basePath, indexFile)
    if (isFileSync(candidate))
      return candidate
  }
  return undefined
}

function inferModuleFormat(filePath: string): 'module-typescript' | 'module' | undefined {
  if (filePath.endsWith('.ts') || filePath.endsWith('.mts'))
    return 'module-typescript'
  if (filePath.endsWith('.mjs'))
    return 'module'
  return undefined
}

function toConfigModuleTarget(configModule: string): { url: string, filePath: string } {
  if (configModule.startsWith('file://')) {
    return {
      url: configModule,
      filePath: fileURLToPath(configModule),
    }
  }
  const filePath = resolve(configModule)
  return {
    url: pathToFileURL(filePath).href,
    filePath,
  }
}

export async function readConfig(
  options: Partial<CatalogOptions>,
  rootOnly = false,
  configModule?: string,
): Promise<Partial<CatalogOptions>> {
  const cwd = getCwd(options)
  const configPath = findConfigFile(cwd, rootOnly)
  if (!configPath)
    return {}

  const cacheBust = `?t=${Date.now()}-${++configLoadSeq}`
  const entryUrl = `${pathToFileURL(configPath).href}${cacheBust}`
  const resolvedConfigModule = configModule ? toConfigModuleTarget(configModule) : undefined

  const importNative = getNativeImport()
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === entryUrl) {
        return {
          url: entryUrl,
          format: 'module-typescript',
          shortCircuit: true,
        }
      }

      if (resolvedConfigModule && (specifier === 'pncat' || specifier === '@pluxel/cli/pncat')) {
        const format = inferModuleFormat(resolvedConfigModule.filePath)
        return {
          url: resolvedConfigModule.url,
          ...(format ? { format } : {}),
          shortCircuit: true,
        }
      }

      if ((specifier.startsWith('./') || specifier.startsWith('../')) && context.parentURL?.startsWith('file:')) {
        const parentDir = dirname(fileURLToPath(context.parentURL))
        const [specPath] = specifier.split(/[?#]/, 1)
        const resolved = resolveRelativeFile(resolve(parentDir, specPath))
        if (resolved) {
          const url = pathToFileURL(resolved).href
          const format = inferModuleFormat(resolved)
          const shouldBust = !resolved.includes('/node_modules/') && !resolved.includes('\\node_modules\\')
          return {
            url: shouldBust ? `${url}${cacheBust}` : url,
            ...(format ? { format } : {}),
            shortCircuit: true,
          }
        }
      }

      return nextResolve(specifier, context)
    },
  })

  try {
    const loaded = await importNative(entryUrl)
    const normalized = normalizeConfig(loaded)
    return isObject(normalized) ? normalized as Partial<CatalogOptions> : {}
  }
  finally {
    hooks.deregister()
  }
}

export async function resolveConfig(options: Partial<CommandOptions> & Pick<Partial<CatalogOptions>, 'agent'>, rootOnly = false, configModule?: string): Promise<CatalogOptions> {
  const defaults = cloneDeep(DEFAULT_CATALOG_OPTIONS)
  options = normalizeConfig(options)
  const { depFields, excludeDepFields, ...rest } = options
  const commandOptions = rest as Partial<CatalogOptions>

  if (isObject(depFields))
    commandOptions.depFields = depFields as DepFieldOptions

  const configOptions = await readConfig(commandOptions, rootOnly, configModule)

  // catalog rules can only be defined in the config file
  const catalogRules = configOptions.catalogRules || []
  delete configOptions.catalogRules

  const merged = mergeDeep<CatalogOptions>(mergeDeep(defaults, configOptions), commandOptions)

  if (!merged.agent || !PACKAGE_MANAGERS.includes(merged.agent))
    merged.agent = await detectPackageManager(merged.cwd)

  merged.cwd = merged.cwd || await detectWorkspaceRoot(merged.agent)
  merged.catalogRules = catalogRules
  merged.depFields = applyDepFields(merged.depFields, depFields, excludeDepFields)

  return sanitizeOptions(merged)
}

function normalizeConfig<T extends object>(options: T): T {
  // interop
  if ('default' in options)
    return options.default as T

  return options
}

function sanitizeOptions(options: CatalogOptions): CatalogOptions {
  if (typeof options.catalog === 'boolean')
    delete options.catalog
  return options
}

function applyDepFields(
  depFieldOptions: DepFieldOptions | undefined,
  depFields?: CommandOptions['depFields'],
  excludeDepFields?: CommandOptions['excludeDepFields'],
): DepFieldOptions | undefined {
  let nextDepFields = depFieldOptions ? { ...depFieldOptions } : undefined

  if (typeof depFields === 'string' || Array.isArray(depFields))
    nextDepFields = toDepFieldOptions(parseDepFieldValues(depFields))

  if (!excludeDepFields)
    return nextDepFields

  nextDepFields ??= {}
  for (const depField of parseDepFieldValues(excludeDepFields))
    nextDepFields[depField] = false

  return nextDepFields
}

function parseDepFieldValues(input: string | string[]): DepType[] {
  const depFields = new Set<DepType>()
  const invalidValues: string[] = []

  for (const value of splitOptionValues(input)) {
    const resolved = DEPS_FIELDS.filter(depField =>
      depField === value || CLI_DEP_FIELD_ALIASES[depField].includes(value),
    )

    if (resolved.length === 0) {
      invalidValues.push(value)
      continue
    }

    for (const depField of resolved)
      depFields.add(depField)
  }

  if (invalidValues.length > 0) {
    throw new Error(
      `invalid dep fields: ${invalidValues.join(', ')}. please use one of the following: ${DEPS_FIELDS.join(', ')}`,
    )
  }

  return Array.from(depFields)
}

function splitOptionValues(input: string | string[]): string[] {
  const values = Array.isArray(input) ? input : [input]
  return values.flatMap(value => value.split(',')).map(value => value.trim()).filter(Boolean)
}

function toDepFieldOptions(enabledDepFields: DepType[]): DepFieldOptions {
  const depFields = Object.fromEntries(DEPS_FIELDS.map(depField => [depField, false])) as DepFieldOptions

  for (const depField of enabledDepFields)
    depFields[depField] = true

  return depFields
}
