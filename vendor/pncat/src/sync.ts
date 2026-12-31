import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { resolve } from 'pathe'
import { resolveConfig } from './config'
import { COMMON_DEPS_FIELDS, DEPS_FIELDS } from './constants'
import { createDependenciesFilter, createDepCatalogIndex, getCwd, isDepFieldEnabled, parseDependencies } from './utils'
import { findPackageJsonPaths } from './io/workspace'
import { isCatalogSpecifier, parseCatalogSpecifier } from './utils/catalog'
import { PnpmCatalog } from './catalog-handler/pnpm-workspace'

export interface CatalogSyncMatch {
  catalog: string
  name: string
  current: string
  target: string
}
export interface CatalogSyncOptions {
  root: string
  versions: Record<string, string>
  /** Bundled pncat public entry used by config imports instead of a consumer installation. */
  configModule?: string
  /** Executable used in migration guidance; independent callers retain pncat. */
  command?: string
  /** Preserve published peer compatibility; explicit core upgrades may disable. */
  preservePeerRanges?: boolean
  /** Return true when an existing catalog specifier already satisfies the target policy. */
  isSatisfied?: (entry: CatalogSyncMatch) => boolean
}
export interface CatalogSyncChange {
  file: string
  field: string
  name: string
  before: string | undefined
  after: string
}
export interface CatalogSyncPlan {
  changes: CatalogSyncChange[]
  conflicts: string[]
}
interface PendingPlan {
  catalog: PnpmCatalog
  snapshots: Map<string, string | undefined>
  memberPaths: string[]
  conflicts: string[]
  catalogChanged: boolean
  configModule?: string
  configFingerprint: string
}
const pending = new WeakMap<CatalogSyncPlan, PendingPlan>()
const simpleRange = /^(?:npm:(?:@[^/\s]+\/)?[^@\s]+@)?[~^]?\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/

/** Plan catalog changes without writing, installing, or consulting a registry. */
export async function planCatalogSync(input: CatalogSyncOptions): Promise<CatalogSyncPlan> {
  const root = resolve(input.root)
  const workspaceFile = resolve(root, 'pnpm-workspace.yaml')
  const snapshots = new Map<string, string | undefined>()
  if (!existsSync(workspaceFile)) return { changes: [], conflicts: [`Catalog synchronization requires ${workspaceFile}; declare the pnpm workspace first`] }
  const yaml = await readFile(workspaceFile, 'utf8')
  snapshots.set(workspaceFile, yaml)
  const configFile = resolve(root, 'pncat.config.ts')
  snapshots.set(configFile, existsSync(configFile) ? await readFile(configFile, 'utf8') : undefined)
  const options = await resolveConfig({ cwd: root, recursive: true, agent: 'pnpm' }, true, input.configModule)
  const configFingerprint = fingerprintConfig(options)
  // Use the same inputs for discovery, dependency checks and the pre-write comparison.
  options.agent = 'pnpm'
  options.ignoreOtherWorkspaces = false
  const handler = new PnpmCatalog(options)
  handler.loadWorkspaceFile(workspaceFile, yaml)
  const workspace = await handler.toJSON()
  const index = createDepCatalogIndex(workspace)
  const memberPaths = await findPackageJsonPaths(options, workspace)
  const files = memberPaths.filter(path => path !== 'pnpm-workspace.yaml')
  const manifests = await Promise.all(files.map(async (path) => {
    const file = resolve(root, path)
    return [file, await readFile(file, 'utf8')] as const
  }))
  const shouldCatalog = createDependenciesFilter(options.include, options.exclude, options.allowedProtocols, options.specifierOptions)
  const plan: CatalogSyncPlan = { changes: [], conflicts: [] }
  const changes = new Map<string, CatalogSyncChange>()
  const peerReferences = new Set<string>()
  const regularReferences = new Set<string>()
  const key = (catalog: string, name: string) => `${catalog}\0${name}`
  const migrationConflicts: string[] = []
  for (const [file, text] of manifests) {
    snapshots.set(file, text)
    const raw = JSON.parse(text)
    // Excluded fields still own catalog references, but never require migration.
    for (const field of DEPS_FIELDS) {
      const migrate = field !== 'peerDependencies' && COMMON_DEPS_FIELDS.some(key => key === field) && isDepFieldEnabled(options, field)
      for (const dep of parseDependencies(raw, field, shouldCatalog, options)) {
        if (!isCatalogSpecifier(dep.specifier)) {
          if (migrate && dep.catalogable && simpleRange.test(dep.specifier))
            migrationConflicts.push(`${file}: ${field}.${dep.name} uses bare range ${dep.specifier}; run ${input.command ?? 'pncat'} migrate --yes --no-install before catalog synchronization`)
          continue
        }
        const name = parseCatalogSpecifier(dep.specifier)
        if (!index.get(dep.name)?.some(entry => entry.catalogName === name))
          plan.conflicts.push(`${file}: unresolved ${dep.name} ${dep.specifier}`)
        const id = key(name, dep.name)
        if (field === 'peerDependencies') peerReferences.add(id)
        else regularReferences.add(id)
      }
    }
  }
  for (const [name, specifier] of Object.entries(input.versions)) {
    if (!simpleRange.test(specifier)) plan.conflicts.push(`Unsupported policy range for ${name}: ${specifier}`)
  }
  const setCatalog = async (catalog: string, name: string, specifier: string) => {
    const before = index.get(name)?.find(entry => entry.catalogName === catalog)?.specifier
    if (before === specifier) return
    const id = key(catalog, name)
    const prior = changes.get(id)
    if (prior && prior.after !== specifier) {
      plan.conflicts.push(`Conflicting ranges for ${name} in ${catalog}: ${prior.after} and ${specifier}`)
      return
    }
    changes.set(id, { file: workspaceFile, field: catalog === 'default' ? 'catalog' : `catalogs.${catalog}`, name, before, after: specifier })
    await handler.setPackage(catalog, name, specifier)
  }
  for (const [name, entries] of index) {
    const version = input.versions[name]
    if (version === undefined || !simpleRange.test(version)) continue
    for (const entry of entries) {
      const id = key(entry.catalogName, name)
      // A peer-only catalog owns compatibility, not the installed version.
      if (input.preservePeerRanges !== false && peerReferences.has(id) && !regularReferences.has(id)) continue
      if (input.isSatisfied?.({ catalog: entry.catalogName, name, current: entry.specifier, target: version })) continue
      if (input.preservePeerRanges !== false && peerReferences.has(id) && entry.specifier !== version) {
        plan.conflicts.push(`Shared peer catalog ${entry.catalogName}.${name} cannot change from ${entry.specifier} to ${version}; separate peer compatibility into a peer-only catalog before synchronizing`)
        continue
      }
      await setCatalog(entry.catalogName, name, version)
    }
  }
  plan.conflicts.push(...migrationConflicts)
  plan.changes.unshift(...changes.values())
  pending.set(plan, { catalog: handler, snapshots, catalogChanged: changes.size > 0, configModule: input.configModule, configFingerprint, memberPaths, conflicts: [...plan.conflicts] })
  return plan
}

/** Reject stale/conflicting plans before using pncat's existing writers. */
export async function applyCatalogSync(plan: CatalogSyncPlan): Promise<void> {
  const state = pending.get(plan)
  if (!state) throw new Error('Unknown or already applied catalog plan')
  pending.delete(plan)
  if (state.conflicts.length) throw new Error(state.conflicts.join('\n'))
  const members = await findPackageJsonPaths(state.catalog.options)
  if (JSON.stringify(members) !== JSON.stringify(state.memberPaths)) throw new Error('Workspace members changed; plan again')
  for (const [file, before] of state.snapshots) {
    if ((existsSync(file) ? await readFile(file, 'utf8') : undefined) !== before) throw new Error(`Catalog input changed; plan again: ${file}`)
  }
  // Config loading cache-busts the entry and local relative imports, so
  // re-evaluating also observes edits to imported rule helpers.
  const config = await resolveConfig({ cwd: getCwd(state.catalog.options), recursive: true }, true, state.configModule)
  if (fingerprintConfig(config) !== state.configFingerprint) throw new Error('Catalog config input changed; plan again')
  if (state.catalogChanged) await state.catalog.writeWorkspace()
}

function fingerprintConfig(config: unknown): string {
  return JSON.stringify(config, (_key, value) => {
    if (value instanceof RegExp) return { regexp: String(value) }
    if (typeof value === 'function') return { function: String(value) }
    return value
  })
}
