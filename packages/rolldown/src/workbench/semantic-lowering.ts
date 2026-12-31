import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import {
	WORKBENCH_FEDERATION_SHARED_MODULES,
	createWorkbenchFederationProducerPlan,
	workbenchFederationProducerName,
	type WorkbenchDeclarationIdentity,
	type WorkbenchFederationProducerPlan,
} from '@pluxel/core/federation'
import { pluginDefinitionIndexKey, type PluginDefinitionAddress } from '@pluxel/core'
import type { WorkbenchContentSet } from '@pluxel/core/internal'
import {
	collectPlacementIcons,
	parseWorkbenchPlacement,
	parseWorkbenchSourcePath,
	type WorkbenchPlacement,
} from '@pluxel/workbench/internal/transport'
import type { ParseResult, Program } from 'oxc-parser'
import { dirname, extname, isAbsolute, relative, resolve } from 'pathe'
import {
	compilePluxelParaglide,
	ensureParaglideForImport,
	isParaglideGeneratedFile,
	isPluxelParaglideImport,
	paraglideImportPackageRoot,
	type CompiledPluxelParaglideProject,
} from '../i18n/compiler.ts'
import {
	resolvePackageJsonPathWithOxc,
	resolveWithOxc,
	type OxcResolveOptions,
	type OxcResolveResult,
} from '../resolver/oxc.ts'
import { readModuleImports, type CollectedImportSpecifier } from '../compiler/imports.ts'
import { parseStandaloneWithLang, walkAst } from '../compiler/ast.ts'
import { findNearestTsconfig, loadEffectiveTsconfig } from '../typescript/tsconfig.ts'
import { resolveWorkbenchFederationShared } from './build-contract.ts'
import { assertWorkbenchIconGlyph } from './icons.ts'

type Node = {
	type?: unknown
	start?: unknown
	end?: unknown
	name?: unknown
	value?: unknown
	[key: string]: unknown
}

type PluginOwner = Readonly<{
	className: string
	definition: PluginDefinitionAddress
}>

type ImportBinding = Readonly<{
	source: string
	resolved?: string
	imported: string
	namespace: boolean
}>

type ExportBinding =
	| Readonly<{ kind: 'namespace' }>
	| Readonly<{ kind: 'local'; local: string }>
	| Readonly<{ kind: 'reexport'; source: string; resolved?: string; imported: string }>

type ModuleFacts = Readonly<{
	id: string
	code: string
	ast: Program
	imports: ReadonlyMap<string, ImportBinding>
	exports: ReadonlyMap<string, ExportBinding>
	exportAll: readonly Readonly<{ source: string; resolved?: string }>[]
	constants: ReadonlyMap<string, Node>
	functions: ReadonlyMap<string, Node>
}>

type PublishFact = Readonly<{
	owner: PluginOwner
	moduleId: string
	definitionExpression: Node
	hasBindings: boolean
}>

type BindingRef = Readonly<{
	moduleId: string
	localName: string
}>

type RendererSourceImport = Readonly<CollectedImportSpecifier>

type RendererGraphImport = RendererSourceImport & Readonly<{ target?: string }>

type RendererGraphModule = Readonly<{
	path: string
	source: string
	hasRendererCalls: boolean
	imports: readonly RendererGraphImport[]
}>

type RendererDefinitionImport = Readonly<{
	start: number
	localName: string
	valueSpecifier: string
	typeSpecifiers: readonly string[]
}>

type Descriptor = Readonly<{ moduleId: string; expression: Node }> &
	(
		| Readonly<{
				kind: 'view'
				hasState: boolean
				renderer: string
				placement: WorkbenchPlacement
		  }>
		| Readonly<{ kind: 'attachment'; renderer: string }>
		| Readonly<{
				kind: 'content'
				document: string
				placement: WorkbenchPlacement
				slots: ReadonlyMap<string, WorkbenchSemanticContentSlot>
		  }>
		| Readonly<{
				kind: 'attachment-placement'
				provider: DefinedEntry
				placement: WorkbenchPlacement
		  }>
	)

type Definition = Readonly<{
	binding: BindingRef
	exportName: string
	entries: ReadonlyMap<string, Descriptor>
}>

type DefinedEntry = Readonly<{
	definition: Definition
	key: string
	descriptor: Descriptor
}>

type FunctionValue = Readonly<{
	moduleId: string
	node: Node
}>

type RecordValue = ReadonlyMap<string, SemanticValue>

type SemanticValue =
	| string
	| number
	| boolean
	| null
	| Descriptor
	| Definition
	| DefinedEntry
	| FunctionValue
	| RecordValue

type EvaluationEnvironment = ReadonlyMap<string, SemanticValue>

const WORKBENCH_IMPORTS = new Set(['@pluxel/workbench'])
const WORKBENCH_REACT_IMPORTS = new Set(['@pluxel/workbench/react'])
const ENTRY_KEY = /^[A-Za-z][A-Za-z0-9_]*$/
const RESERVED_ENTRY_KEYS = new Set(['__proto__', 'prototype', 'constructor', 'then'])
const GENERATED_ABI_VERSION = 5
const BUILD_REVISION_VERSION = 8
const WORKBENCH_GENERATED_KEEP = 3
const FIXED_SHARED_PACKAGES = new Set(
	WORKBENCH_FEDERATION_SHARED_MODULES.map(packageNameFromSpecifier),
)
const CODE_SOURCE_EXTENSIONS = new Set([
	'.js',
	'.jsx',
	'.ts',
	'.tsx',
	'.mjs',
	'.mts',
	'.cjs',
	'.cts',
])
const STYLE_SOURCE_EXTENSIONS = new Set(['.css', '.scss', '.sass', '.less'])
const SOURCE_RESOLVE_EXTENSIONS = [
	'.tsx',
	'.ts',
	'.jsx',
	'.js',
	'.mts',
	'.mjs',
	'.cts',
	'.cjs',
	'.css',
	'.scss',
	'.sass',
	'.less',
	'.json',
] as const

export type WorkbenchPackageMode = 'development' | 'source' | 'distribution'

export function workbenchCustomConditions(packageMode: WorkbenchPackageMode): string[] {
	return packageMode === 'distribution'
		? ['production']
		: [
				'@pluxel/hmr',
				'@pluxel/source',
				packageMode === 'development' ? 'development' : 'production',
			]
}

export function workbenchPackageConditions(packageMode: WorkbenchPackageMode): string[] {
	return [...workbenchCustomConditions(packageMode), 'module', 'browser', 'import', 'default']
}

function sourceResolveOptionsFor(packageMode: WorkbenchPackageMode) {
	return {
		conditionNames: workbenchPackageConditions(packageMode),
		extensions: SOURCE_RESOLVE_EXTENSIONS,
		tsconfig: 'auto',
	} satisfies OxcResolveOptions
}

const SOURCE_RESOLVE_OPTIONS = sourceResolveOptionsFor('development')

export type WorkbenchSemanticModuleInput = Readonly<{
	id: string
	code: string
	ast: Program
	owners: readonly PluginOwner[]
	resolve(source: string): Promise<string | undefined>
}>

export type WorkbenchSemanticProducerCompilation = Readonly<{
	/** Exact source and package files already consumed by revision hashing. */
	sources: readonly string[]
	/** Translation projects included in this revision and tracked by the artifact watcher. */
	i18n?: readonly CompiledPluxelParaglideProject[]
	plan: WorkbenchFederationProducerPlan
	/** Package root containing the generated Bridge and resolving the producer dependency graph. */
	root: string
	/** Revision of only the projected browser runtime graph (independent of type-only and server files). */
	runtimeRevision: string
}>

export type WorkbenchSemanticContentSlot =
	| Readonly<{
			kind: 'data'
			key: string
	  }>
	| Readonly<{
			kind: 'action'
			key: string
			label: string
			input: 'none' | 'dialog' | 'embedded'
			confirm?: string
	  }>

export type WorkbenchSemanticContentCompilation = Readonly<{
	contentSet: WorkbenchContentSet
	digest: string
	bytes: Uint8Array
	/** Package root containing the Markdown source or packaged Content artifact. */
	root: string
	/** Exact Markdown source dependencies. Empty when reusing a packaged artifact. */
	sources: readonly string[]
}>

type WorkbenchDefinitionCompilation = {
	declarations: Map<string, ModuleFacts>
	producer?: WorkbenchSemanticProducerCompilation
	content?: WorkbenchSemanticContentCompilation
}

type WorkbenchSemanticCompilationSnapshot = Readonly<{
	definitions: Map<string, WorkbenchDefinitionCompilation>
	producers: readonly WorkbenchSemanticProducerCompilation[]
	content: readonly WorkbenchSemanticContentCompilation[]
}>

export type WorkbenchSemanticLowering = Readonly<{
	reset(): void
	invalidate(id?: string): void
	/** Only a complete set of ordinary edits permits reuse from the last accepted snapshot. */
	invalidateArtifacts(changedFiles?: readonly string[]): void
	remove(id: string): void
	beginUpdate(id: string): Readonly<{
		isCurrent(): boolean
		collect(input: WorkbenchSemanticModuleInput): Promise<boolean>
		remove(): boolean
	}>
	/** Isolated candidate facts; the caller selects conflict-free modules when committing. */
	fork(): Readonly<{
		lowering: WorkbenchSemanticLowering
		changedModules(): readonly string[]
		commit(moduleIds: Iterable<string>): void
	}>
	collect(input: WorkbenchSemanticModuleInput): Promise<void>
	plans(definitions?: ReadonlySet<string>): Promise<readonly WorkbenchFederationProducerPlan[]>
	compilations(
		definitions?: ReadonlySet<string>,
	): Promise<readonly WorkbenchSemanticProducerCompilation[]>
	contentCompilations(
		definitions?: ReadonlySet<string>,
	): Promise<readonly WorkbenchSemanticContentCompilation[]>
}>

/**
 * Semantic Workbench compiler. It interprets only a closed, side-effect-free subset of module
 * expressions rooted at the final `workbench.define(...)` binding. Plugin modules are never
 * evaluated, imported, or executed by the toolchain.
 */
export function createWorkbenchSemanticLowering(root: string): WorkbenchSemanticLowering {
	return createWorkbenchModuleStore(resolve(root), new Map())
}

type CollectedWorkbenchModule = Readonly<{
	facts?: ModuleFacts
	/** Imported declarations read directly from disk, without a Vite transform. */
	fromDisk?: boolean
	publications: ReadonlyMap<string, PublishFact>
}>

function createWorkbenchModuleStore(
	sourceRoot: string,
	collected: Map<string, CollectedWorkbenchModule>,
	memo = {
		syntax: new Map<string, WorkbenchSourceSyntax>(),
		definitions: new Map<string, WorkbenchDefinitionCompilation>(),
	},
): WorkbenchSemanticLowering {
	const collecting = new Map<string, symbol>()
	const dirtyModules = new Set<string>()
	let finalized: Promise<WorkbenchSemanticCompilationSnapshot> | undefined
	let finalizedSelection: string | undefined
	let changes: ReadonlySet<string> | undefined
	let revision = 0
	const invalidate = (moduleId?: string) => {
		revision++
		finalized = undefined
		changes = undefined
		if (moduleId === undefined) return
		const id = stripQuery(resolve(moduleId))
		collecting.delete(id)
		dirtyModules.add(id)
	}
	const markChanged = (id: string) => {
		revision++
		finalized = undefined
		if (changes !== undefined) {
			changes = new Set([...changes, id])
		}
	}
	const remove = (moduleId: string) => {
		const id = stripQuery(resolve(moduleId))
		collecting.delete(id)
		dirtyModules.delete(id)
		collected.delete(id)
		markChanged(id)
	}
	const reset = () => {
		memo.syntax = new Map()
		memo.definitions = new Map()
		collected.clear()
		collecting.clear()
		dirtyModules.clear()
		invalidate()
	}

	const collect = async (input: WorkbenchSemanticModuleInput, token: symbol): Promise<boolean> => {
		const id = stripQuery(resolve(input.id))
		if (collecting.get(id) !== token) return false
		const facts = await moduleFacts(id, input.code, input.ast, input.resolve)
		if (collecting.get(id) !== token) return false
		const owners = new Map(input.owners.map((owner) => [owner.className, owner] as const))
		const nextPublications = new Map<string, PublishFact>()

		for (const statement of input.ast.body as unknown as Node[]) {
			const declaration = unwrapDeclaration(statement)
			if (declaration?.type !== 'ClassDeclaration') continue
			const className = identifierName(declaration.id)
			if (!className) continue
			const publication = readPublication(declaration, facts, className, owners.get(className))
			if (!publication) continue
			const owner = publication.owner
			const key = pluginDefinitionIndexKey(owner.definition)
			if (nextPublications.has(key)) {
				throw semanticError(id, `${className} has duplicate Workbench publication ownership`)
			}
			nextPublications.set(key, publication)
		}

		// Commit the module and its ownership together, only after collection fully succeeds.
		for (const [moduleId, module] of collected) {
			if (moduleId === id) continue
			for (const [key, publication] of nextPublications) {
				if (module.publications.has(key)) {
					throw semanticError(
						id,
						`${publication.owner.className} has duplicate Workbench publication ownership`,
					)
				}
			}
		}
		collected.set(id, { facts, publications: nextPublications })
		collecting.delete(id)
		dirtyModules.delete(id)
		markChanged(id)
		return true
	}

	const beginUpdate = (moduleId: string): ReturnType<WorkbenchSemanticLowering['beginUpdate']> => {
		const id = stripQuery(resolve(moduleId))
		const token = Symbol()
		collecting.set(id, token)
		return Object.freeze({
			isCurrent: () => collecting.get(id) === token,
			collect: (input: WorkbenchSemanticModuleInput) => collect(input, token),
			remove: () => {
				if (collecting.get(id) !== token) return false
				remove(id)
				return true
			},
		})
	}

	const snapshot = async (
		definitions?: ReadonlySet<string>,
	): Promise<WorkbenchSemanticCompilationSnapshot> => {
		const currentRevision = revision
		const selected = definitions === undefined ? undefined : new Set(definitions)
		const selection = selected === undefined ? undefined : JSON.stringify([...selected].sort())
		if (!finalized || finalizedSelection !== selection) {
			const modules = currentModules()
			finalizedSelection = selection
			const inputs = new WorkbenchGraphInputs({ previous: memo.syntax })
			const reuse = changes && { changes, definitions: memo.definitions }
			finalized = compileWorkbenchSnapshot(sourceRoot, modules, inputs, selected, reuse).then(
				(result) => {
					if (revision === currentRevision) {
						// Preserve syntax for skipped producers only after all fresh reads have settled.
						for (const [key, value] of result.definitions) {
							if (value !== reuse?.definitions.get(key)) continue
							for (const file of value.producer?.sources ?? []) {
								const cached = memo.syntax.get(file)
								if (cached && !inputs.syntax.has(file)) inputs.syntax.set(file, cached)
							}
						}
						memo.definitions = result.definitions
						memo.syntax = inputs.syntax
						// Keep successful imported facts with their owning generation, so rollback never
						// reconstructs the retained definition from rejected files on disk.
						for (const [id, facts] of result.modules) {
							const previous = collected.get(id)
							if (previous?.facts !== facts)
								collected.set(id, {
									facts,
									fromDisk: true,
									publications: modules.get(id)?.publications ?? new Map(),
								})
							dirtyModules.delete(id)
						}
					}
					return result
				},
			)
		}
		const pending = finalized
		try {
			const result = await pending
			return currentRevision === revision ? result : snapshot(selected)
		} catch (error) {
			if (currentRevision !== revision) return snapshot(selected)
			if (finalized === pending) finalized = undefined
			throw error
		}
	}
	const currentModules = (): Map<string, CollectedWorkbenchModule> => {
		const modules = new Map(collected)
		for (const id of dirtyModules) {
			const previous = modules.get(id)
			if (previous) modules.set(id, { publications: previous.publications })
		}
		return modules
	}
	return Object.freeze({
		reset,
		invalidate,
		invalidateArtifacts(changedFiles?: readonly string[]) {
			invalidate()
			if (changedFiles) changes = new Set(changedFiles.map((file) => stripQuery(resolve(file))))
			// A retried batch does not necessarily get a second watchChange. Refresh
			// direct reads without replacing any authoritative transform in this candidate.
			for (const [id, module] of collected) {
				if (module.fromDisk && (!changes || changes.has(id))) {
					collected.set(id, { publications: module.publications })
				}
			}
		},
		remove,
		beginUpdate,
		collect: async (input: WorkbenchSemanticModuleInput) => {
			await beginUpdate(input.id).collect(input)
		},
		plans: async (definitions) => {
			const result = await snapshot(definitions)
			return Object.freeze(result.producers.map(({ plan }) => plan))
		},
		compilations: async (definitions) => {
			const result = await snapshot(definitions)
			return result.producers
		},
		contentCompilations: async (definitions) => {
			const result = await snapshot(definitions)
			return result.content
		},
		fork: () => {
			const baseline = new Map(collected)
			const candidate = currentModules()
			// The route now owns these invalidations. Its candidate may refresh them; the
			// ambient view retains accepted facts until conflict-free candidate modules commit.
			dirtyModules.clear()
			invalidate()
			const candidateMemo = { ...memo }
			const lowering = createWorkbenchModuleStore(sourceRoot, candidate, candidateMemo)
			return Object.freeze({
				lowering,
				changedModules: () =>
					[...new Set([...baseline.keys(), ...candidate.keys()])].filter(
						(id) => baseline.get(id) !== candidate.get(id),
					),
				commit: (moduleIds: Iterable<string>) => {
					// A content-only generation may have no module IDs to invalidate.
					invalidate()
					memo.syntax = candidateMemo.syntax
					memo.definitions = candidateMemo.definitions
					for (const moduleId of moduleIds) {
						const id = stripQuery(resolve(moduleId))
						remove(id)
						const module = candidate.get(id)
						if (module) collected.set(id, module)
					}
				},
			})
		},
	})
}

async function compileWorkbenchSnapshot(
	sourceRoot: string,
	collected: ReadonlyMap<string, CollectedWorkbenchModule>,
	inputs: WorkbenchGraphInputs,
	definitions?: ReadonlySet<string>,
	previous?: {
		changes: ReadonlySet<string>
		definitions: ReadonlyMap<string, WorkbenchDefinitionCompilation>
	},
): Promise<WorkbenchSemanticCompilationSnapshot & { modules: ReadonlyMap<string, ModuleFacts> }> {
	const modules = new Map<string, ModuleFacts>()
	const publications = new Map<string, PublishFact>()
	for (const [id, module] of collected) {
		if (module.facts) modules.set(id, module.facts)
		for (const [key, publication] of module.publications)
			if (definitions === undefined || definitions.has(key)) publications.set(key, publication)
	}
	// In-flight reads and failures belong only to this snapshot; only successful facts may commit.
	const getModule = createDefinitionModuleReader(
		modules,
		(id) => readFile(id, 'utf8'),
		async (source, importer) => {
			await ensureParaglideForImport(source, importer, { cache: inputs.i18n })
			return inputs.resolveImport(importer, source)?.path
		},
	)
	const finalizePlans = async (): Promise<WorkbenchSemanticCompilationSnapshot> => {
		const compiled = new Map<string, WorkbenchDefinitionCompilation>()
		for (const [ownerKey, publication] of [...publications].sort(([a], [b]) =>
			a.localeCompare(b),
		)) {
			const prior = previous?.definitions.get(ownerKey)
			if (prior && previous && canReuseDefinition(prior, modules, previous.changes)) {
				compiled.set(ownerKey, prior)
				continue
			}

			// Include declaration helpers and re-exports even when they aren't part of the
			// renderer's runtime or type graph (in particular for Markdown-only plugins).
			const compilation: WorkbenchDefinitionCompilation = { declarations: new Map() }
			compiled.set(ownerKey, compilation)
			const readDefinition = publishedDefinitionReader(async (id) => {
				const facts = await getModule(id)
				compilation.declarations.set(facts.id, facts)
				return facts
			})
			const definition = await readDefinition(publication)
			const buildRoot = resolveProducerBuildRoot(sourceRoot, publication.moduleId)
			const contentEntries = [...definition.entries]
				.filter(
					(entry): entry is [string, Extract<Descriptor, { kind: 'content' }>] =>
						entry[1].kind === 'content',
				)
				.sort(([left], [right]) => left.localeCompare(right))
			if (contentEntries.length > 0) {
				const { compileWorkbenchContentSet } = await import('./content-compiler.ts')
				compilation.content = await compileWorkbenchContentSet({
					definition: publication.owner.definition,
					root: buildRoot,
					entries: contentEntries.map(([key, descriptor]) => ({
						key,
						sourcePath: resolve(dirname(definition.binding.moduleId), descriptor.document),
						slots: [...descriptor.slots.values()],
					})),
				})
			}
			const localEntries = [...definition.entries]
				.filter(
					(entry): entry is [string, Extract<Descriptor, { renderer: string }>] =>
						entry[1].kind === 'view' || entry[1].kind === 'attachment',
				)
				.sort(([left], [right]) => left.localeCompare(right))
			if (localEntries.length === 0) continue

			const producer = workbenchFederationProducerName(publication.owner.definition)
			const entries = localEntries.map(([key, descriptor]) => ({
				descriptor: Object.freeze({
					kind: descriptor.kind,
					owner: publication.owner.definition,
					key,
				}),
				placement: descriptor.kind === 'view' ? descriptor.placement : undefined,
				renderer: resolve(dirname(definition.binding.moduleId), descriptor.renderer),
			}))
			const preparedEntries = await Promise.all(
				entries.map((entry) =>
					prepareBridgeEntry({
						root: buildRoot,
						producer,
						identity: entry.descriptor,
						definition,
						renderer: entry.renderer,
						inputs,
					}),
				),
			)
			const {
				revision: buildRevision,
				runtimeRevision,
				sources,
				i18n,
			} = await buildRevisionFor(
				buildRoot,
				sourceRoot,
				publication.owner.definition,
				definition,
				entries,
				preparedEntries,
				inputs,
			)
			const generatedEntries = await Promise.all(
				preparedEntries.map(async (prepared, index) => ({
					descriptor: entries[index]!.descriptor,
					bridgeEntryPath: await writePreparedBridgeEntry({
						root: buildRoot,
						producer,
						revision: runtimeRevision,
						prepared,
					}),
				})),
			)
			await pruneGeneratedRevisions(
				resolve(buildRoot, '.pluxel/workbench-generated', producer),
				runtimeRevision,
			)
			const plan = createWorkbenchFederationProducerPlan({
				definition: publication.owner.definition,
				buildRevision,
				entries: generatedEntries.map(({ descriptor, bridgeEntryPath }) => ({
					descriptor,
					bridgeEntryPath,
				})),
			})
			compilation.producer = Object.freeze({
				plan,
				root: buildRoot,
				sources,
				i18n,
				runtimeRevision,
			})
		}
		const producers: WorkbenchSemanticProducerCompilation[] = []
		const content: WorkbenchSemanticContentCompilation[] = []
		for (const compilation of compiled.values()) {
			if (compilation.producer) producers.push(compilation.producer)
			if (compilation.content) content.push(compilation.content)
		}
		return Object.freeze({
			definitions: compiled,
			producers: Object.freeze(producers),
			content: Object.freeze(content),
		})
	}

	return { ...(await finalizePlans()), modules }
}

function canReuseDefinition(
	previous: WorkbenchDefinitionCompilation,
	modules: ReadonlyMap<string, ModuleFacts>,
	changes: ReadonlySet<string>,
): boolean {
	for (const [id, facts] of previous.declarations) {
		if (modules.get(id) !== facts || changes.has(id)) return false
	}
	const { producer, content } = previous
	// Packaged Markdown has no source list: always revalidate the actual inventory.
	if (
		content &&
		(content.sources.length === 0 || content.sources.some((file) => changes.has(file)))
	)
		return false
	if (producer?.sources.some((file) => changes.has(file))) return false
	for (const file of changes) {
		if (producer?.i18n?.some((project) => project.matchesSource(file))) return false
	}
	return true
}

function createDefinitionModuleReader(
	modules: Map<string, ModuleFacts>,
	read: (id: string) => Promise<string>,
	resolveModule: (source: string, importer: string) => Promise<string | undefined>,
	options?: { cache?: boolean },
) {
	const loadingModules = new Map<string, Promise<ModuleFacts>>()
	return async (id: string): Promise<ModuleFacts> => {
		const canonicalId = stripQuery(resolve(id))
		const existing = modules.get(canonicalId)
		if (existing) return existing
		let pending = loadingModules.get(canonicalId)
		if (!pending) {
			pending = (async () => {
				const code = await read(canonicalId).catch((cause) => {
					throw new Error(`[workbench-semantic] cannot read imported module ${canonicalId}`, {
						cause,
					})
				})
				const ast = parseStandaloneWithLang(code, canonicalId, options)
				if (!ast) throw semanticError(canonicalId, 'failed to parse imported definition module')
				const facts = await moduleFacts(canonicalId, code, ast, async (source) =>
					resolveModule(source, canonicalId),
				)
				modules.set(canonicalId, facts)
				return facts
			})()
			loadingModules.set(canonicalId, pending)
		}
		return pending
	}
}

function publishedDefinitionReader(getModule: (id: string) => Promise<ModuleFacts>) {
	// Resolve ESM binding identity before interpreting it as a definition, helper or slot map.
	// Distinct const exports may hold the same value and still conflict through export *.
	const findExportBinding = async (
		moduleId: string,
		exportName: string,
		seen: ReadonlySet<string>,
	): Promise<BindingRef | undefined> => {
		const marker = `${moduleId}\0${exportName}`
		if (seen.has(marker)) return undefined
		const nextSeen = new Set(seen).add(marker)
		const module = await getModule(moduleId)
		const exported = module.exports.get(exportName)
		if (exported) {
			if (exported.kind === 'namespace')
				throw semanticError(
					moduleId,
					`Workbench declaration cannot use namespace export ${exportName}`,
				)
			const imported = exported.kind === 'reexport' ? exported : module.imports.get(exported.local)
			if (imported) {
				if (!imported.resolved || ('namespace' in imported && imported.namespace))
					throw semanticError(moduleId, `cannot resolve re-export ${exportName}`)
				return findExportBinding(imported.resolved, imported.imported, nextSeen)
			}
			if (exported.kind === 'local') return { moduleId, localName: exported.local }
		}
		if (exportName === 'default') return undefined
		let found: BindingRef | undefined
		for (const source of module.exportAll) {
			if (!source.resolved)
				throw semanticError(moduleId, `cannot resolve star export from ${source.source}`)
			const candidate = await findExportBinding(source.resolved, exportName, nextSeen)
			if (!candidate) continue
			if (
				found &&
				(found.moduleId !== candidate.moduleId || found.localName !== candidate.localName)
			)
				throw semanticError(moduleId, `ambiguous re-exported Workbench binding ${exportName}`)
			found = candidate
		}
		return found
	}

	const resolveExportBinding = async (
		moduleId: string,
		exportName: string,
	): Promise<BindingRef> => {
		const binding = await findExportBinding(moduleId, exportName, new Set())
		if (!binding)
			throw semanticError(moduleId, `imported Workbench export ${exportName} is missing`)
		return binding
	}

	const resolveDefinitionBinding = async (
		moduleId: string,
		expression: Node,
		seen: Set<string>,
	): Promise<BindingRef> => {
		const value = unwrapExpression(expression)
		if (value.type !== 'Identifier' || typeof value.name !== 'string') {
			throw semanticError(
				moduleId,
				'publish() first argument must be a statically traceable final workbench.define() binding',
			)
		}
		const marker = `${moduleId}\0${value.name}`
		if (seen.has(marker)) throw semanticError(moduleId, 'cyclic Workbench definition binding')
		seen.add(marker)
		const module = await getModule(moduleId)
		const imported = module.imports.get(value.name)
		if (imported) {
			if (imported.namespace || !imported.resolved) {
				throw semanticError(moduleId, `cannot resolve definition import ${value.name}`)
			}
			const binding = await resolveExportBinding(imported.resolved, imported.imported)
			return resolveDefinitionBinding(
				binding.moduleId,
				{ type: 'Identifier', name: binding.localName },
				seen,
			)
		}
		const initializer = module.constants.get(value.name)
		if (!initializer) {
			throw semanticError(moduleId, `definition binding ${value.name} must be a module-level const`)
		}
		const unwrapped = unwrapExpression(initializer)
		if (isWorkbenchCall(unwrapped, module, 'define')) return { moduleId, localName: value.name }
		if (unwrapped.type === 'Identifier') {
			return resolveDefinitionBinding(moduleId, unwrapped, seen)
		}
		throw semanticError(
			moduleId,
			`${value.name} must be the final workbench.define(...) binding, not a dynamic expression`,
		)
	}

	const evaluateDefinition = async (binding: BindingRef): Promise<Definition> => {
		const module = await getModule(binding.moduleId)
		const initializer = module.constants.get(binding.localName)
		if (!initializer) throw semanticError(binding.moduleId, 'definition binding disappeared')
		const call = unwrapExpression(initializer)
		if (!isWorkbenchCall(call, module, 'define')) {
			throw semanticError(binding.moduleId, `${binding.localName} is not workbench.define(...)`)
		}
		const args = nodes(call.arguments)
		if (args.length !== 1) {
			throw semanticError(
				binding.moduleId,
				'workbench.define() requires one options object { owner, moduleUrl, entries }',
			)
		}
		const { moduleId: optionsModule, properties } = await staticObjectProperties(
			binding.moduleId,
			args[0]!,
			'workbench.define()',
		)
		checkEntryOptions(optionsModule, 'define', properties, ['owner', 'moduleUrl', 'entries'])
		const ownerNode = properties.get('owner')
		const moduleUrlNode = properties.get('moduleUrl')
		const entriesNode = properties.get('entries')
		if (!ownerNode || !moduleUrlNode || !entriesNode) {
			throw semanticError(
				optionsModule,
				'workbench.define() requires owner, moduleUrl, and entries',
			)
		}
		const unwrappedOwner = unwrapExpression(ownerNode)
		if (unwrappedOwner.type === 'Literal' || unwrappedOwner.type === 'ObjectExpression') {
			throw semanticError(optionsModule, 'workbench.define() owner must be a PluginRef expression')
		}
		if (!isImportMetaUrl(moduleUrlNode)) {
			throw semanticError(optionsModule, 'workbench.define() moduleUrl must be import.meta.url')
		}
		const entriesValue = await evaluateExpression(optionsModule, entriesNode, new Map(), new Set())
		if (!(entriesValue instanceof Map)) {
			throw semanticError(optionsModule, 'workbench.define() entries must resolve to one record')
		}
		const exportName = exportedName(module, binding.localName)
		if (!exportName) {
			throw semanticError(
				binding.moduleId,
				`${binding.localName} must be a named export so generated Bridge entries can import its exact descriptor`,
			)
		}
		const entries = new Map<string, Descriptor>()
		let defaultTabKey: string | undefined
		for (const [key, entry] of entriesValue) {
			assertEntryKey(binding.moduleId, key)
			if (!isDescriptor(entry)) {
				throw semanticError(
					binding.moduleId,
					`${binding.localName}.${key} is not a Workbench descriptor`,
				)
			}
			if (
				entry.kind !== 'attachment' &&
				entry.placement.kind === 'tab' &&
				entry.placement.default
			) {
				if (defaultTabKey !== undefined) {
					throw semanticError(
						binding.moduleId,
						`${binding.localName}: at most one tab may set default: true (found "${defaultTabKey}" and "${key}")`,
					)
				}
				defaultTabKey = key
			}
			entries.set(key, entry)
		}
		if (entries.size === 0) {
			throw semanticError(binding.moduleId, `${binding.localName} must not be empty`)
		}
		return Object.freeze({
			binding,
			exportName,
			entries: entries as ReadonlyMap<string, Descriptor>,
		})
	}

	const evaluateExpression = async (
		moduleId: string,
		expression: Node,
		environment: EvaluationEnvironment,
		stack: Set<string>,
	): Promise<SemanticValue> => {
		const node = unwrapExpression(expression)
		const module = await getModule(moduleId)
		switch (node.type) {
			case 'Literal':
				if (
					typeof node.value === 'string' ||
					typeof node.value === 'number' ||
					typeof node.value === 'boolean' ||
					node.value === null
				) {
					return node.value as string | number | boolean | null
				}
				break
			case 'UnaryExpression': {
				if (node.operator !== '-') break
				const operand = await evaluateExpression(
					moduleId,
					object(node.argument)!,
					environment,
					stack,
				)
				if (typeof operand === 'number') return -operand
				break
			}
			case 'Identifier': {
				const name = String(node.name)
				if (environment.has(name)) return environment.get(name)!
				const imported = module.imports.get(name)
				if (imported) {
					if (!imported.resolved || imported.namespace) {
						throw semanticError(moduleId, `unsupported imported value ${name}`)
					}
					const binding = await resolveExportBinding(imported.resolved, imported.imported)
					return evaluateIdentifier(binding.moduleId, binding.localName, environment, stack)
				}
				return evaluateIdentifier(moduleId, name, environment, stack)
			}
			case 'ObjectExpression': {
				const record = new Map<string, SemanticValue>()
				for (const property of nodes(node.properties)) {
					if (property.type === 'SpreadElement') {
						const spread = await evaluateExpression(
							moduleId,
							object(property.argument)!,
							environment,
							stack,
						)
						if (!(spread instanceof Map)) {
							throw semanticError(moduleId, 'Workbench entry spread must resolve to a record')
						}
						for (const [key, value] of spread) record.set(key, value)
						continue
					}
					if (property.type !== 'Property' || property.computed === true) {
						throw semanticError(moduleId, 'Workbench entry record requires static properties')
					}
					const key = propertyName(property.key)
					if (!key) throw semanticError(moduleId, 'Workbench entry key must be static')
					const valueNode = object(property.value)
					if (!valueNode) throw semanticError(moduleId, `Workbench entry ${key} has no value`)
					record.set(key, await evaluateExpression(moduleId, valueNode, environment, stack))
				}
				return record
			}
			case 'TemplateLiteral': {
				const expressions = nodes(node.expressions)
				const quasis = nodes(node.quasis)
				let output = ''
				for (let index = 0; index < quasis.length; index += 1) {
					const quasi = quasis[index]!
					const text = object(quasi.value)
					output += String(text?.cooked ?? text?.raw ?? '')
					const expressionNode = expressions[index]
					if (expressionNode) {
						const value = await evaluateExpression(moduleId, expressionNode, environment, stack)
						if (!isPrimitive(value)) {
							throw semanticError(moduleId, 'template interpolation must be a static primitive')
						}
						output += String(value)
					}
				}
				return output
			}
			case 'MemberExpression': {
				const base = await evaluateExpression(moduleId, object(node.object)!, environment, stack)
				const key = memberName(node)
				if (!key) throw semanticError(moduleId, 'computed Workbench member is not static')
				if (isDefinition(base)) {
					const descriptor = base.entries.get(key)
					if (!descriptor) throw semanticError(moduleId, `definition has no entry ${key}`)
					return Object.freeze({ definition: base, key, descriptor })
				}
				if (base instanceof Map && base.has(key)) return base.get(key)!
				throw semanticError(moduleId, `unsupported static member access .${key}`)
			}
			case 'CallExpression':
				return evaluateCall(moduleId, node, environment, stack)
			case 'ArrowFunctionExpression':
			case 'FunctionExpression':
			case 'FunctionDeclaration':
				return Object.freeze({ moduleId, node })
		}
		throw semanticError(
			moduleId,
			`dynamic Workbench topology expression ${String(node.type ?? 'unknown')} is not supported`,
		)
	}

	const evaluateIdentifier = async (
		moduleId: string,
		name: string,
		environment: EvaluationEnvironment,
		stack: Set<string>,
	): Promise<SemanticValue> => {
		const marker = `${moduleId}\0${name}`
		if (stack.has(marker)) throw semanticError(moduleId, `cyclic static value ${name}`)
		const nextStack = new Set(stack).add(marker)
		const module = await getModule(moduleId)
		const initializer = module.constants.get(name)
		if (initializer) {
			if (isWorkbenchCall(unwrapExpression(initializer), module, 'define')) {
				return evaluateDefinition({ moduleId, localName: name })
			}
			return evaluateExpression(moduleId, initializer, environment, nextStack)
		}
		const fn = module.functions.get(name)
		if (fn) return Object.freeze({ moduleId, node: fn })
		throw semanticError(moduleId, `cannot statically resolve ${name}`)
	}

	const parseContentSlots = async (
		moduleId: string,
		expression: Node | undefined,
		environment: EvaluationEnvironment,
		stack: Set<string>,
	): Promise<ReadonlyMap<string, WorkbenchSemanticContentSlot>> => {
		if (!expression) return new Map()
		const { moduleId: slotsModule, properties } = await staticObjectProperties(
			moduleId,
			expression,
			'workbench.content() slot map',
		)
		const slots = new Map<string, WorkbenchSemanticContentSlot>()
		for (const [key, value] of properties) {
			assertEntryKey(slotsModule, key)
			slots.set(key, await parseContentSlot(slotsModule, key, value, environment, stack))
		}
		return new Map([...slots].sort(([left], [right]) => left.localeCompare(right)))
	}

	const parseContentSlot = async (
		moduleId: string,
		key: string,
		expression: Node,
		environment: EvaluationEnvironment,
		stack: Set<string>,
	): Promise<WorkbenchSemanticContentSlot> => {
		const resolved = await resolveStaticValueNode(
			moduleId,
			expression,
			`Workbench Content slot ${key}`,
			new Set(),
		)
		const call = resolved.node
		const module = await getModule(resolved.moduleId)
		if (call.type !== 'CallExpression') {
			throw semanticError(moduleId, `Workbench Content slot ${key} must be workbench.data/action()`)
		}
		const args = nodes(call.arguments)
		if (isWorkbenchCall(call, module, 'data')) {
			if (args.length !== 1) {
				throw semanticError(
					moduleId,
					`workbench.data() for slot ${key} requires one schema binding`,
				)
			}
			await assertSchemaBinding(resolved.moduleId, args[0]!, environment)
			return Object.freeze({ kind: 'data', key })
		}
		if (!isWorkbenchCall(call, module, 'action') || args.length !== 1) {
			throw semanticError(moduleId, `Workbench Content slot ${key} must be workbench.data/action()`)
		}
		const { properties: options, moduleId: optionsModule } = await staticObjectProperties(
			resolved.moduleId,
			args[0]!,
			`workbench.action() for slot ${key}`,
		)
		const allowed = new Set(['label', 'input', 'form', 'confirm'])
		for (const option of options.keys()) {
			if (!allowed.has(option)) {
				throw semanticError(
					moduleId,
					`workbench.action() for slot ${key} has unknown option ${option}`,
				)
			}
		}
		const labelNode = options.get('label')
		if (!labelNode) {
			throw semanticError(moduleId, `workbench.action() for slot ${key} requires label`)
		}
		const label = await evaluateExpression(optionsModule, labelNode, environment, stack)
		if (typeof label !== 'string' || label.length === 0) {
			throw semanticError(moduleId, `workbench.action() for slot ${key} requires a static label`)
		}
		const confirmNode = options.get('confirm')
		const confirm = confirmNode
			? await evaluateExpression(optionsModule, confirmNode, environment, stack)
			: undefined
		if (confirm !== undefined && (typeof confirm !== 'string' || confirm.length === 0)) {
			throw semanticError(
				moduleId,
				`workbench.action() for slot ${key} requires static confirmation text`,
			)
		}
		const inputNode = options.get('input')
		const formNode = options.get('form')
		if (!inputNode) {
			if (formNode) {
				throw semanticError(moduleId, `workbench.action() for slot ${key} form requires input`)
			}
			return Object.freeze({
				kind: 'action',
				key,
				label,
				input: 'none',
				...(confirm === undefined ? {} : { confirm: confirm as string }),
			})
		}
		await assertSchemaBinding(optionsModule, inputNode, environment)
		let input: 'dialog' | 'embedded' = 'dialog'
		if (formNode) {
			const form = await evaluateExpression(optionsModule, formNode, environment, stack)
			if (form !== 'dialog' && form !== 'embedded') {
				throw semanticError(
					moduleId,
					`workbench.action() for slot ${key} form must be "dialog" or "embedded"`,
				)
			}
			input = form
		}
		return Object.freeze({
			kind: 'action',
			key,
			label,
			input,
			...(confirm ? { confirm: confirm as string } : {}),
		})
	}

	const assertSchemaBinding = async (
		moduleId: string,
		expression: Node,
		environment: EvaluationEnvironment,
	): Promise<void> => {
		const node = unwrapExpression(expression)
		if (node.type !== 'Identifier' || typeof node.name !== 'string' || environment.has(node.name)) {
			throw semanticError(moduleId, 'Workbench Content schema must be a module-level binding')
		}
		const module = await getModule(moduleId)
		if (!module.constants.has(node.name) && !module.imports.has(node.name)) {
			throw semanticError(
				moduleId,
				`Workbench Content schema binding ${node.name} is not traceable`,
			)
		}
	}

	const staticObjectProperties = async (moduleId: string, expression: Node, label: string) => {
		const resolved = await resolveStaticValueNode(moduleId, expression, label, new Set())
		if (resolved.node.type !== 'ObjectExpression') {
			throw semanticError(moduleId, `${label} must resolve to one static record`)
		}
		const result = new Map<string, Node>()
		for (const property of nodes(resolved.node.properties)) {
			if (property.type !== 'Property' || property.computed === true) {
				throw semanticError(moduleId, `${label} requires exact static properties`)
			}
			const key = propertyName(property.key)
			if (!key) throw semanticError(moduleId, `${label} property key must be static`)
			if (result.has(key)) throw semanticError(moduleId, `${label} property ${key} is duplicated`)
			const value = object(property.value)
			if (!value) throw semanticError(moduleId, `${label} property ${key} has no value`)
			result.set(key, value)
		}
		return { moduleId: resolved.moduleId, properties: result }
	}

	const resolveStaticValueNode = async (
		moduleId: string,
		expression: Node,
		label: string,
		seen: Set<string>,
	): Promise<Readonly<{ moduleId: string; node: Node }>> => {
		const node = unwrapExpression(expression)
		if (node.type !== 'Identifier' || typeof node.name !== 'string') {
			return Object.freeze({ moduleId, node })
		}
		const marker = `${moduleId}\0${node.name}`
		if (seen.has(marker)) throw semanticError(moduleId, `${label} has a cyclic binding`)
		seen.add(marker)
		const module = await getModule(moduleId)
		const imported = module.imports.get(node.name)
		if (imported) {
			if (imported.namespace || !imported.resolved) {
				throw semanticError(moduleId, `${label} import ${node.name} is not statically traceable`)
			}
			const binding = await resolveExportBinding(imported.resolved, imported.imported)
			return resolveStaticValueNode(
				binding.moduleId,
				{ type: 'Identifier', name: binding.localName },
				label,
				seen,
			)
		}
		const initializer = module.constants.get(node.name)
		if (!initializer)
			throw semanticError(moduleId, `${label} binding ${node.name} is not traceable`)
		return resolveStaticValueNode(moduleId, initializer, label, seen)
	}

	const evaluateCall = async (
		moduleId: string,
		call: Node,
		environment: EvaluationEnvironment,
		stack: Set<string>,
	): Promise<SemanticValue> => {
		const module = await getModule(moduleId)
		const callee = unwrapExpression(object(call.callee)!)
		const args = nodes(call.arguments)
		if (callee.type === 'MemberExpression') {
			const method = memberName(callee)
			const objectNode = object(callee.object)!
			if (isWorkbenchMember(callee, module)) {
				switch (method) {
					case 'view':
					case 'stateView':
					case 'attachment': {
						if (args.length !== 1)
							throw semanticError(moduleId, `workbench.${method}() requires one options record`)
						const options = await evaluateExpression(moduleId, args[0]!, environment, stack)
						if (!(options instanceof Map))
							throw semanticError(moduleId, `workbench.${method}() requires one options record`)
						checkEntryOptions(
							moduleId,
							method,
							options,
							method === 'attachment' ? ['renderer'] : ['renderer', 'placement'],
						)
						const renderer = sourcePath(moduleId, 'renderer', options.get('renderer'))
						return method === 'attachment'
							? { kind: method, renderer, moduleId, expression: call }
							: {
									kind: 'view',
									hasState: method === 'stateView',
									renderer,
									moduleId,
									expression: call,
									placement: placement(moduleId, options.get('placement')),
								}
					}
					case 'content': {
						if (args.length !== 1)
							throw semanticError(moduleId, 'workbench.content() requires one options record')
						const { properties: options, moduleId: optionsModule } = await staticObjectProperties(
							moduleId,
							args[0]!,
							'workbench.content()',
						)
						checkEntryOptions(moduleId, method, options, ['document', 'placement', 'slots'])
						const document = options.get('document')
						const position = options.get('placement')
						if (!document || !position)
							throw semanticError(moduleId, 'workbench.content() requires document and placement')
						return {
							kind: 'content',
							moduleId,
							expression: call,
							placement: placement(
								moduleId,
								await evaluateExpression(optionsModule, position, environment, stack),
							),
							document: sourcePath(
								moduleId,
								'document',
								await evaluateExpression(optionsModule, document, environment, stack),
							),
							slots: await parseContentSlots(
								optionsModule,
								options.get('slots'),
								environment,
								stack,
							),
						}
					}
					case 'define':
						throw semanticError(moduleId, 'nested workbench.define() is not a valid entry value')
				}
			}
			const base = await evaluateExpression(moduleId, objectNode, environment, stack)
			if (method === 'place' && isDefinedEntry(base) && base.descriptor.kind === 'attachment') {
				if (args.length !== 1) {
					throw semanticError(moduleId, 'Attachment.place() must receive one static placement')
				}
				return Object.freeze({
					kind: 'attachment-placement',
					provider: base,
					placement: placement(
						moduleId,
						await evaluateExpression(moduleId, args[0]!, environment, stack),
					),
					moduleId,
					expression: call,
				})
			}
		}

		const callable = await evaluateExpression(moduleId, callee, environment, stack)
		if (!isFunctionValue(callable)) {
			throw semanticError(
				moduleId,
				'Workbench topology may call only a statically resolved pure helper',
			)
		}
		const parameters = nodes(callable.node.params)
		if (parameters.length !== args.length) {
			throw semanticError(moduleId, 'static Workbench helper arguments do not match its parameters')
		}
		const childEnvironment = new Map<string, SemanticValue>()
		for (let index = 0; index < parameters.length; index += 1) {
			const parameter = unwrapExpression(parameters[index]!)
			if (parameter.type !== 'Identifier' || typeof parameter.name !== 'string') {
				throw semanticError(moduleId, 'static Workbench helper parameters must be identifiers')
			}
			childEnvironment.set(
				parameter.name,
				await evaluateExpression(moduleId, args[index]!, environment, stack),
			)
		}
		const body = object(callable.node.body)
		if (!body) throw semanticError(callable.moduleId, 'static Workbench helper has no body')
		if (body.type !== 'BlockStatement') {
			return evaluateExpression(callable.moduleId, body, childEnvironment, stack)
		}
		const statements = nodes(body.body)
		if (statements.length !== 1 || statements[0]?.type !== 'ReturnStatement') {
			throw semanticError(
				callable.moduleId,
				'static Workbench helper must contain exactly one unconditional return',
			)
		}
		const returned = object(statements[0]!.argument)
		if (!returned)
			throw semanticError(callable.moduleId, 'static Workbench helper must return a value')
		return evaluateExpression(callable.moduleId, returned, childEnvironment, stack)
	}

	return async (publication: PublishFact): Promise<Definition> => {
		const definitionBinding = await resolveDefinitionBinding(
			publication.moduleId,
			publication.definitionExpression,
			new Set(),
		)
		const definition = await evaluateDefinition(definitionBinding)
		const requiresBindings = [...definition.entries.values()].some(
			(descriptor) => descriptor.kind !== 'content' || descriptor.slots.size > 0,
		)
		if (publication.hasBindings !== requiresBindings) {
			throw semanticError(
				publication.moduleId,
				requiresBindings
					? 'publish() requires bindings for every View, Attachment, and interactive Content'
					: 'static Content-only publish() must not receive bindings',
			)
		}
		return definition
	}
}

type SourceRange = { file: string; start: number; end: number }

function sourceRange(file: string, node: Node): SourceRange {
	return { file, start: Number(node.start), end: Number(node.end) }
}

/** Reads the same owner publication and static definition as the build, without preparing artifacts. */
export async function inspectWorkbenchPublication(options: {
	owner: PluginOwner & { moduleId: string }
	read: (file: string) => Promise<string>
	resolve: (source: string, importer: string) => Promise<string | undefined>
}): Promise<{
	localName: string
	exportName: string
	declaration: SourceRange
	entries: (
		| {
				kind: 'attachment'
				key: string
				declaration: SourceRange
				consumerApi: 'none' | 'required' | 'unknown'
		  }
		| {
				kind: 'view' | 'content' | 'attachment-placement'
				key: string
				declaration: SourceRange
				placement: WorkbenchPlacement
		  }
	)[]
} | null> {
	const getModule = createDefinitionModuleReader(new Map(), options.read, options.resolve, {
		cache: false,
	})
	const owner = options.owner
	const module = await getModule(owner.moduleId)
	const classDeclaration = (module.ast.body as unknown as Node[])
		.map(unwrapDeclaration)
		.find(
			(node) => node?.type === 'ClassDeclaration' && identifierName(node.id) === owner.className,
		)
	if (!classDeclaration)
		throw semanticError(owner.moduleId, `cannot locate owning class ${owner.className}`)
	const published = readPublication(classDeclaration, module, owner.className, owner)
	if (!published) return null
	const definition = await publishedDefinitionReader(getModule)(published)
	const { moduleId, localName } = definition.binding
	const definitionModule = await getModule(moduleId)
	const entries = []
	for (const [key, descriptor] of definition.entries) {
		const declaration = sourceRange(descriptor.moduleId, descriptor.expression)
		if (descriptor.kind === 'attachment') {
			const consumerApi = await attachmentConsumerApi(descriptor, getModule)
			entries.push({ kind: descriptor.kind, key, declaration, consumerApi })
		} else {
			entries.push({ kind: descriptor.kind, key, declaration, placement: descriptor.placement })
		}
	}
	return {
		localName,
		exportName: definition.exportName,
		declaration: sourceRange(moduleId, definitionModule.constants.get(localName)!),
		entries,
	}
}

/** Only claim a role that follows from the authored types. Helpers, aliases and erased types
 * that need TS instantiation still have a useful entry location. */
async function attachmentConsumerApi(
	descriptor: Extract<Descriptor, { kind: 'attachment' }>,
	getModule: (file: string) => Promise<ModuleFacts>,
): Promise<'none' | 'required' | 'unknown'> {
	const args = nodes(object(descriptor.expression.typeArguments)?.params)
	if (args.length === 1 || args[1]?.type === 'TSNeverKeyword') return 'none'
	const name = identifierName(args[1]?.typeName)
	if (!name) return 'unknown'
	let module = await getModule(descriptor.moduleId)
	// A generic helper can shadow a module-level type with the same name.
	let shadowed = false
	walkAst(module.ast, (node) => {
		if (
			Number(node.start) <= Number(descriptor.expression.start) &&
			Number(node.end) >= Number(descriptor.expression.end) &&
			nodes(object(node.typeParameters)?.params).some(
				(parameter) => identifierName(parameter.name) === name,
			)
		)
			shadowed = true
	})
	if (shadowed) return 'unknown'
	let local = name
	const imported = module.imports.get(name)
	if (imported) {
		if (!imported.resolved || imported.namespace) return 'unknown'
		module = await getModule(imported.resolved)
		const exported = module.exports.get(imported.imported)
		if (exported?.kind !== 'local') return 'unknown'
		local = exported.local
	}
	const declaration = (module.ast.body as unknown as Node[])
		.map(unwrapDeclaration)
		.find((node) => node && identifierName(node.id) === local)
	if (declaration?.type === 'TSInterfaceDeclaration' || declaration?.type === 'ClassDeclaration')
		return 'required'
	if (
		declaration?.type === 'TSTypeAliasDeclaration' &&
		object(declaration.typeAnnotation)?.type === 'TSNeverKeyword'
	)
		return 'none'
	return 'unknown'
}

function resolveProducerBuildRoot(sourceRoot: string, publicationModuleId: string): string {
	let directory = dirname(resolve(publicationModuleId))
	for (;;) {
		if (existsSync(resolve(directory, 'package.json'))) return directory
		const parent = dirname(directory)
		if (parent === directory) return sourceRoot
		directory = parent
	}
}

async function moduleFacts(
	id: string,
	code: string,
	ast: Program,
	resolveSpecifier: (source: string) => Promise<string | undefined>,
): Promise<ModuleFacts> {
	const imports = new Map<string, ImportBinding>()
	const exports = new Map<string, ExportBinding>()
	const exportAll: Array<Readonly<{ source: string; resolved?: string }>> = []
	const constants = new Map<string, Node>()
	const functions = new Map<string, Node>()
	const body = ast.body as unknown as Node[]
	const toResolve = new Set<string>()
	for (const statement of body) {
		if (statement.type === 'ImportDeclaration') {
			const source = literalString(statement.source)
			if (source && !WORKBENCH_IMPORTS.has(source)) toResolve.add(source)
			continue
		}
		if (statement.type === 'ExportNamedDeclaration' && statement.exportKind !== 'type') {
			const source = literalString(statement.source)
			if (
				source &&
				nodes(statement.specifiers).some((specifier) => specifier.exportKind !== 'type')
			)
				toResolve.add(source)
			continue
		}
		if (statement.type === 'ExportAllDeclaration' && statement.exportKind !== 'type') {
			const source = literalString(statement.source)
			if (source && !propertyName(statement.exported)) toResolve.add(source)
		}
	}
	const resolvedSpecifiers = new Map<string, string | undefined>()
	if (toResolve.size > 0) {
		const entries = await Promise.all(
			[...toResolve].map(async (source) => {
				const value = await resolveSpecifier(source)
				const stripped = value ? stripQuery(value) : undefined
				if (stripped && isAbsolute(stripped)) {
					return [source, stripQuery(resolve(stripped))] as const
				}
				try {
					const diskPath = resolveWithOxc(dirname(id), source, SOURCE_RESOLVE_OPTIONS)?.path
					return [source, diskPath ? stripQuery(resolve(diskPath)) : undefined] as const
				} catch {
					return [source, undefined] as const
				}
			}),
		)
		for (const [source, target] of entries) resolvedSpecifiers.set(source, target)
	}
	for (const statement of body) {
		if (statement.type === 'ImportDeclaration') {
			const source = literalString(statement.source)
			if (!source) continue
			const resolved = WORKBENCH_IMPORTS.has(source) ? undefined : resolvedSpecifiers.get(source)
			for (const specifier of nodes(statement.specifiers)) {
				const local = identifierName(specifier.local)
				if (!local) continue
				if (specifier.type === 'ImportNamespaceSpecifier') {
					imports.set(local, { source, resolved, imported: '*', namespace: true })
				} else if (specifier.type === 'ImportDefaultSpecifier') {
					imports.set(local, {
						source,
						resolved,
						imported: 'default',
						namespace: false,
					})
				} else if (specifier.type === 'ImportSpecifier') {
					imports.set(local, {
						source,
						resolved,
						imported: propertyName(specifier.imported) ?? local,
						namespace: false,
					})
				}
			}
			continue
		}

		const declaration = unwrapDeclaration(statement)
		if (declaration?.type === 'VariableDeclaration' && declaration.kind === 'const') {
			for (const declarator of nodes(declaration.declarations)) {
				const name = identifierName(declarator.id)
				const initializer = object(declarator.init)
				if (name && initializer) constants.set(name, initializer)
			}
		}
		if (declaration?.type === 'FunctionDeclaration') {
			const name = identifierName(declaration.id)
			if (name) functions.set(name, declaration)
		}

		if (statement.type === 'ExportNamedDeclaration') {
			const source = literalString(statement.source)
			const resolved =
				source && statement.exportKind !== 'type' ? resolvedSpecifiers.get(source) : undefined
			for (const specifier of nodes(statement.specifiers)) {
				if (statement.exportKind === 'type' || specifier.exportKind === 'type') continue
				const exported = propertyName(specifier.exported)
				const local = propertyName(specifier.local)
				if (!exported || !local) continue
				exports.set(
					exported,
					source
						? { kind: 'reexport', source, resolved, imported: local }
						: { kind: 'local', local },
				)
			}
			const declaredName = declaration ? declarationName(declaration) : undefined
			if (declaredName) exports.set(declaredName, { kind: 'local', local: declaredName })
		}
		if (statement.type === 'ExportDefaultDeclaration') {
			const declaredName = identifierName(statement.declaration) ?? declarationName(statement)
			if (declaredName) exports.set('default', { kind: 'local', local: declaredName })
		}
		if (statement.type === 'ExportAllDeclaration' && statement.exportKind !== 'type') {
			const source = literalString(statement.source)
			if (!source) continue
			const namespace = propertyName(statement.exported)
			if (namespace) {
				exports.set(namespace, { kind: 'namespace' })
				continue
			}
			exportAll.push({ source, resolved: resolvedSpecifiers.get(source) })
		}
	}
	return Object.freeze({
		id,
		code,
		ast,
		imports,
		exports,
		exportAll: Object.freeze(exportAll),
		constants,
		functions,
	})
}

function readPublication(
	declaration: Node,
	facts: ModuleFacts,
	className: string,
	owner?: PluginOwner,
): PublishFact | undefined {
	const id = facts.id
	const calls = collectPublishCalls(declaration, facts)
	if (calls.length === 0) return undefined
	if (!owner) {
		throw semanticError(
			id,
			`${className} calls ctx.service(Workbench).publish(), but only the owning @Plugin class may publish`,
		)
	}
	if (calls.length !== 1) {
		throw semanticError(id, `${className} must publish exactly once`)
	}
	const call = calls[0]!
	if (!isUnconditionalInitPublication(declaration, call)) {
		throw semanticError(
			id,
			`${className} publication must be one unconditional statement in init(): call publish() directly or assign its result to a local variable`,
		)
	}
	const args = nodes(call.arguments)
	if (args.length === 0 || args.length > 2) {
		throw semanticError(id, `${className} publish() must receive definition and optional bindings`)
	}
	return { owner, moduleId: id, definitionExpression: args[0]!, hasBindings: args.length === 2 }
}

function collectPublishCalls(classNode: Node, module: ModuleFacts): Node[] {
	const calls: Node[] = []
	walkAst(classNode.body, (node) => {
		if (node.type === 'CallExpression' && isPublishCallee(node.callee, module)) calls.push(node)
	})
	return calls
}

/** Recognize declared Workbench provenance, including an optional imported-type reference. */
function isWorkbenchService(input: Node, module: ModuleFacts, seen = new Set<string>()): boolean {
	const value = unwrapExpression(input)
	if (value.type === 'MemberExpression' && memberName(value) === 'Workbench') {
		const binding = module.imports.get(identifierName(value.object) ?? '')
		return Boolean(binding?.namespace && WORKBENCH_IMPORTS.has(binding.source))
	}
	const name = identifierName(value)
	if (!name || seen.has(name)) return false
	seen.add(name)
	const binding = module.imports.get(name)
	if (binding?.imported === 'Workbench' && WORKBENCH_IMPORTS.has(binding.source)) return true
	const initializer = module.constants.get(name)
	if (!initializer) return false
	const reference = unwrapExpression(initializer)
	if (reference.type === 'Identifier') return isWorkbenchService(reference, module, seen)
	if (reference.type !== 'CallExpression') return false
	const callee = unwrapExpression(object(reference.callee) ?? {})
	const helper = module.imports.get(
		identifierName(callee.type === 'MemberExpression' ? callee.object : callee) ?? '',
	)
	const isRef =
		helper?.source === '@pluxel/core' &&
		(helper.namespace
			? memberName(callee) === 'defineServiceRef'
			: helper.imported === 'defineServiceRef')
	const args = nodes(object(reference.typeArguments)?.params)
	const type = args.length === 1 ? args[0] : undefined
	const imported =
		type?.type === 'TSTypeReference'
			? module.imports.get(identifierName(type.typeName) ?? '')
			: undefined
	return Boolean(
		isRef && imported?.imported === 'Workbench' && WORKBENCH_IMPORTS.has(imported.source),
	)
}

function isPublishCallee(input: unknown, module: ModuleFacts): boolean {
	const publish = unwrapExpression(object(input) ?? {})
	if (publish.type !== 'MemberExpression' || memberName(publish) !== 'publish') return false
	const workbench = unwrapExpression(object(publish.object) ?? {})
	if (workbench.type !== 'CallExpression') return false
	const service = unwrapExpression(object(workbench.callee) ?? {})
	const args = nodes(workbench.arguments)
	if (
		service.type !== 'MemberExpression' ||
		memberName(service) !== 'service' ||
		args.length !== 1 ||
		!isWorkbenchService(args[0]!, module)
	)
		return false
	const ctx = unwrapExpression(object(service.object) ?? {})
	return (
		ctx.type === 'MemberExpression' &&
		memberName(ctx) === 'ctx' &&
		unwrapExpression(object(ctx.object) ?? {}).type === 'ThisExpression'
	)
}

function isUnconditionalInitPublication(classNode: Node, call: Node): boolean {
	for (const element of nodes(object(classNode.body)?.body)) {
		if (element.type !== 'MethodDefinition' || propertyName(element.key) !== 'init') continue
		const body = object(object(element.value)?.body)
		if (body?.type !== 'BlockStatement') return false
		return nodes(body.body).some((statement) => {
			if (statement.type === 'VariableDeclaration') {
				return nodes(statement.declarations).some(
					(local) => unwrapExpression(object(local.init) ?? {}) === call,
				)
			}
			return (
				statement.type === 'ExpressionStatement' &&
				unwrapExpression(object(statement.expression) ?? {}) === call
			)
		})
	}
	return false
}

function isWorkbenchCall(call: Node, module: ModuleFacts, method: string): boolean {
	return (
		call.type === 'CallExpression' &&
		object(call.callee)?.type === 'MemberExpression' &&
		memberName(object(call.callee)!) === method &&
		isWorkbenchMember(object(call.callee)!, module)
	)
}

function isWorkbenchMember(member: Node, module: ModuleFacts): boolean {
	const owner = unwrapExpression(object(member.object) ?? {})
	if (owner.type !== 'Identifier' || typeof owner.name !== 'string') return false
	const imported = module.imports.get(owner.name)
	return Boolean(
		imported && WORKBENCH_IMPORTS.has(imported.source) && imported.imported === 'workbench',
	)
}

function exportedName(module: ModuleFacts, localName: string): string | undefined {
	return [...module.exports]
		.filter(([, binding]) => binding.kind === 'local' && binding.local === localName)
		.map(([name]) => name)
		.filter((name) => name !== 'default')
		.sort()[0]
}

type PreparedGeneratedFile = Readonly<{
	fileName: string
	content: string
}>

type PreparedBridgeEntry = Readonly<{
	bridgeFileName: string
	bridgeSource: string
	files: readonly PreparedGeneratedFile[]
	hasProjection: boolean
}>

async function prepareBridgeEntry(input: {
	root: string
	producer: string
	identity: WorkbenchDeclarationIdentity
	definition: Definition
	renderer: string
	inputs: WorkbenchGraphInputs
}): Promise<PreparedBridgeEntry> {
	// Relative paths from `.pluxel/workbench-generated/<producer>/<revision>/` depend only on
	// directory depth (1 segment per revision), never on the revision string itself.
	const placeholderDir = resolve(
		input.root,
		'.pluxel/workbench-generated',
		input.producer,
		'0'.repeat(24),
	)
	const bridgeFileName = `${input.identity.key}.tsx`
	const bridgePath = resolve(placeholderDir, bridgeFileName)
	const projected = await prepareProjectedRenderer({
		generatedDir: placeholderDir,
		identity: input.identity,
		definition: input.definition,
		renderer: input.renderer,
		inputs: input.inputs,
	})
	const rendererImport = relativeImport(bridgePath, projected.rendererPath)
	const bridgeSource = [
		'// Generated by @pluxel/rolldown. Do not edit.',
		`import { createWorkbenchBridge } from '@pluxel/workbench/internal/react'`,
		`import Renderer from ${JSON.stringify(rendererImport)}`,
		'',
		`export default createWorkbenchBridge(${JSON.stringify(input.identity)}, Renderer)`,
		'',
	].join('\n')
	return Object.freeze({
		bridgeFileName,
		bridgeSource,
		files: projected.files,
		hasProjection: projected.hasProjection,
	})
}

async function writePreparedBridgeEntry(input: {
	root: string
	producer: string
	revision: string
	prepared: PreparedBridgeEntry
}): Promise<string> {
	// An accepted plan must keep pointing to its own generated files while a newer
	// candidate compiles or builds in the background.
	const generatedDir = resolve(
		input.root,
		'.pluxel/workbench-generated',
		input.producer,
		input.revision,
	)
	await mkdir(generatedDir, { recursive: true })
	for (const file of input.prepared.files) {
		const targetPath = resolve(generatedDir, file.fileName)
		const previous = await readFile(targetPath, 'utf-8').catch((): undefined => undefined)
		if (previous !== file.content) await writeFile(targetPath, file.content, 'utf-8')
	}
	const bridgePath = resolve(generatedDir, input.prepared.bridgeFileName)
	const previous = await readFile(bridgePath, 'utf-8').catch((): undefined => undefined)
	if (previous !== input.prepared.bridgeSource) {
		await writeFile(bridgePath, input.prepared.bridgeSource, 'utf-8')
	}
	return normalizeRelativePath(relative(input.root, bridgePath), 'generated Bridge entry')
}

async function pruneGeneratedRevisions(
	producerDir: string,
	currentRevision: string,
): Promise<void> {
	const entries = await readdir(producerDir).catch((): string[] => [])
	const revisions: Array<{ name: string; mtime: number }> = []
	for (const name of entries) {
		if (name === currentRevision || name.includes('.candidate-')) continue
		const info = await stat(resolve(producerDir, name)).catch((): null => null)
		if (info?.isDirectory()) revisions.push({ name, mtime: info.mtimeMs })
	}
	revisions.sort((a, b) => b.mtime - a.mtime)
	for (const stale of revisions.slice(Math.max(0, WORKBENCH_GENERATED_KEEP - 1))) {
		await rm(resolve(producerDir, stale.name), { recursive: true, force: true }).catch(
			(): undefined => undefined,
		)
	}
}

async function prepareProjectedRenderer(input: {
	generatedDir: string
	identity: WorkbenchDeclarationIdentity
	definition: Definition
	renderer: string
	inputs: WorkbenchGraphInputs
}): Promise<
	Readonly<{
		rendererPath: string
		files: readonly PreparedGeneratedFile[]
		hasProjection: boolean
	}>
> {
	const extension = extname(input.renderer) || '.tsx'
	const rendererFileName = `${input.identity.key}.renderer${extension}`
	const projectionFileName = `${input.identity.key}.definition.ts`
	const rendererPath = resolve(input.generatedDir, rendererFileName)
	const projectionPath = resolve(input.generatedDir, projectionFileName)
	const projectionGraph = await collectRendererProjectionGraph(
		input.renderer,
		input.definition.binding.moduleId,
		input.definition,
		input.identity,
		input.inputs,
	)
	if (!projectionGraph) {
		return Object.freeze({
			rendererPath: input.renderer,
			files: Object.freeze([]),
			hasProjection: false,
		})
	}
	const clonedPaths = new Map<string, { fileName: string; path: string }>()
	const clonedModules = [...projectionGraph.modules]
		.filter(([path]) => projectionGraph.clonePaths.has(path))
		.sort(([left], [right]) => left.localeCompare(right))
	let moduleIndex = 0
	for (const [path] of clonedModules) {
		const fileName =
			path === projectionGraph.rendererPath
				? rendererFileName
				: `${input.identity.key}.renderer-module-${moduleIndex++}${extname(path) || '.ts'}`
		clonedPaths.set(path, { fileName, path: resolve(input.generatedDir, fileName) })
	}
	const files: PreparedGeneratedFile[] = []
	for (const [path, module] of clonedModules) {
		const clone = clonedPaths.get(path)!
		const clonePath = clone.path
		const replacements: Array<Readonly<{ start: number; end: number; value: string }>> = []
		for (const item of module.imports) {
			if (!item.target) continue
			const [cleanSpecifier, querySuffix] = splitQuery(item.specifier)
			if (
				isPluxelParaglideImport(cleanSpecifier) &&
				paraglideImportPackageRoot(path) === paraglideImportPackageRoot(clonePath)
			) {
				continue
			}
			let replacementTarget: string | undefined
			if (item.target === projectionGraph.definitionPath && !item.typeOnly) {
				replacementTarget = projectionPath
			} else {
				replacementTarget = clonedPaths.get(item.target)?.path
				if (
					!replacementTarget &&
					(!isBareSpecifier(cleanSpecifier) || isPluxelParaglideImport(cleanSpecifier))
				) {
					replacementTarget = item.target
				}
			}
			if (!replacementTarget) continue
			if (typeof item.start !== 'number' || typeof item.end !== 'number') {
				throw new TypeError(
					`[workbench-semantic] renderer import has no source range: ${module.path}`,
				)
			}
			if (
				replacementTarget === projectionPath &&
				projectionGraph.definitionImport.typeSpecifiers.length > 0
			) {
				// Preserve the author's types through declaration emit. Only the value import
				// enters the browser graph, even with verbatimModuleSyntax.
				const { start, typeSpecifiers, valueSpecifier } = projectionGraph.definitionImport
				const typesFrom = declarationImport(clonePath, item.target)
				replacements.push({
					start,
					end: item.start,
					value: `import type { ${typeSpecifiers.join(', ')} } from ${JSON.stringify(typesFrom)}\nimport { ${valueSpecifier} } from `,
				})
			}
			replacements.push({
				start: item.start,
				end: item.end,
				value: JSON.stringify(
					`${relativeImport(clonePath, replacementTarget)}${replacementTarget === projectionPath ? '' : querySuffix}`,
				),
			})
		}
		let projected = module.source
		for (const replacement of replacements.sort((left, right) => right.start - left.start)) {
			projected = `${projected.slice(0, replacement.start)}${replacement.value}${projected.slice(replacement.end)}`
		}
		files.push(Object.freeze({ fileName: clone.fileName, content: projected }))
	}
	const renderer = JSON.stringify(`./${rendererFileName}`)
	// The type-only lookup keeps the authored View API and state or both Attachment APIs.
	// Index the final definition so imported types, aliases and composed descriptors work without
	// introducing the server definition into the browser runtime graph.
	const sourceDefinitionImport = declarationImport(
		projectionPath,
		input.definition.binding.moduleId,
	)
	const sourceDefinition = `(typeof import(${JSON.stringify(sourceDefinitionImport)}))[${JSON.stringify(input.definition.exportName)}]`
	const sourceEntry = input.definition.entries.get(input.identity.key)
	const descriptor =
		sourceEntry?.kind === 'view'
			? `workbench.${sourceEntry.hasState ? 'stateView' : 'view'}({ renderer: ${renderer}, placement: ${JSON.stringify(sourceEntry.placement)} })`
			: `workbench.attachment({ renderer: ${renderer} })`
	const projection = [
		'// Generated browser-only Workbench descriptor projection. Do not edit.',
		`import { workbench } from '@pluxel/workbench'`,
		`type ProjectedDefinition = Pick<${sourceDefinition}, ${JSON.stringify(input.identity.key)}>`,
		`export const ${input.definition.exportName}: ProjectedDefinition = workbench.define({`,
		`\towner: { definitionAddress: () => (${JSON.stringify(input.identity.owner)}) } as never,`,
		`\tmoduleUrl: import.meta.url,`,
		`\tentries: {`,
		`\t\t${JSON.stringify(input.identity.key)}: ${descriptor},`,
		`\t},`,
		'}) as unknown as ProjectedDefinition',
		'',
	].join('\n')
	files.push(Object.freeze({ fileName: projectionFileName, content: projection }))
	return Object.freeze({
		rendererPath,
		files: Object.freeze(files),
		hasProjection: true,
	})
}

// Recomputed producers can reuse syntax by canonical path and exact source, never
// renderer programs, resolved edges or file reads from an earlier snapshot.
type WorkbenchSourceSyntax = Readonly<{
	source: string
	imports: readonly RendererSourceImport[]
	hasRendererCalls: boolean
	groups: ReturnType<typeof groupCodeImports>
}>

// A single snapshot may project several views and hash overlapping runtime and type
// graphs. Share immutable file inputs, never a producer's traversal or resolution set.
class WorkbenchGraphInputs {
	private readonly paths = new Map<string, Promise<string>>()
	private readonly files = new Map<string, Promise<Buffer>>()
	private readonly renderers = new Map<string, Promise<RendererGraphModule>>()
	readonly syntax = new Map<string, WorkbenchSourceSyntax>()
	readonly packageDirectories = new Map<string, string | null>()
	readonly i18n: Map<string, Promise<CompiledPluxelParaglideProject | undefined>>
	readonly resolveOptions: ReturnType<typeof sourceResolveOptionsFor>
	private readonly typeOptions: OxcResolveOptions
	private readonly runtimeImports = new Map<string, OxcResolveResult | null>()
	private readonly typeImports = new Map<string, OxcResolveResult | null>()

	constructor(
		private readonly options: {
			cache?: Map<string, Promise<CompiledPluxelParaglideProject | undefined>>
			packageMode?: WorkbenchPackageMode
			previous?: ReadonlyMap<string, WorkbenchSourceSyntax>
		},
	) {
		this.i18n = options.cache ?? new Map()
		this.resolveOptions = sourceResolveOptionsFor(options.packageMode ?? 'development')
		this.typeOptions = {
			...this.resolveOptions,
			conditionNames: ['types', ...this.resolveOptions.conditionNames],
			extensions: ['.d.ts', '.d.mts', '.d.cts', ...SOURCE_RESOLVE_EXTENSIONS],
		}
	}

	// Resolution depends on the importing directory and the graph's fixed conditions.
	// A new snapshot must see new files, changed manifests and retargeted symlinks.
	resolveImport(importer: string, specifier: string, kind: 'runtime' | 'types' = 'runtime') {
		const clean = stripQuery(specifier)
		if (!clean || /^(?:https?:|data:|node:|virtual:)/.test(clean)) return null
		const directory = dirname(importer)
		const cache = kind === 'types' ? this.typeImports : this.runtimeImports
		const key = directory + '\0' + clean
		let hit = cache.get(key)
		if (hit === undefined) {
			hit =
				kind === 'types'
					? resolveTypeImport(directory, clean, this.typeOptions)
					: resolveWithOxc(directory, clean, this.resolveOptions)
			cache.set(key, hit)
		}
		return hit
	}

	realpath(path: string) {
		let result = this.paths.get(path)
		if (!result) this.paths.set(path, (result = realpath(path)))
		return result
	}

	bytes(path: string) {
		let result = this.files.get(path)
		if (!result) this.files.set(path, (result = readFile(path)))
		return result
	}

	imports(path: string, bytes: Buffer) {
		const extension = extname(path).toLowerCase()
		if (!CODE_SOURCE_EXTENSIONS.has(extension)) return assetImports(extension, bytes)
		return (
			this.sourceSyntax(path, bytes)?.groups ?? { runtime: [], typeOnly: [], parseFailed: true }
		)
	}

	private sourceSyntax(path: string, bytes: Buffer): WorkbenchSourceSyntax | undefined {
		const current = this.syntax.get(path)
		if (current) return current
		const source = bytes.toString('utf8')
		let syntax = this.options.previous?.get(path)
		if (syntax?.source !== source) {
			const module = readModuleImports(source, path)
			if (!module) return undefined
			const { parsed, imports } = module
			syntax = {
				source,
				imports,
				hasRendererCalls:
					imports.some(({ specifier }) => WORKBENCH_REACT_IMPORTS.has(specifier)) &&
					collectWorkbenchRendererCalls(parsed.program).length > 0,
				groups: groupCodeImports(parsed, source, imports),
			}
		}
		this.syntax.set(path, syntax)
		return syntax
	}

	renderer(path: string) {
		let result = this.renderers.get(path)
		if (!result) this.renderers.set(path, (result = this.readRenderer(path)))
		return result
	}

	private async readRenderer(path: string): Promise<RendererGraphModule> {
		const bytes = await this.bytes(path).catch((cause) => {
			throw new Error(`[workbench-semantic] renderer dependency is unavailable: ${path}`, {
				cause,
			})
		})
		const syntax = this.sourceSyntax(path, bytes)
		if (!syntax) {
			throw new Error(`[workbench-semantic] cannot verify renderer dependency ${path}`)
		}
		const imports: RendererGraphImport[] = []
		for (const item of syntax.imports) {
			const cleanSpecifier = stripQuery(item.specifier)
			if (cleanSpecifier) await ensureParaglideForImport(cleanSpecifier, path, { cache: this.i18n })
			const hit = this.resolveImport(path, cleanSpecifier)
			const target = hit
				? await this.realpath(resolve(hit.path)).catch(() => resolve(hit.path))
				: undefined
			imports.push(Object.freeze({ ...item, target }))
		}
		return Object.freeze({
			path,
			source: syntax.source,
			hasRendererCalls: syntax.hasRendererCalls,
			imports: Object.freeze(imports),
		})
	}
}

async function collectRendererProjectionGraph(
	rendererPath: string,
	definitionPath: string,
	definitionObject: Definition,
	identity: WorkbenchDeclarationIdentity,
	inputs: WorkbenchGraphInputs,
): Promise<
	| Readonly<{
			modules: ReadonlyMap<string, RendererGraphModule>
			clonePaths: ReadonlySet<string>
			rendererPath: string
			definitionPath: string
			definitionImport: RendererDefinitionImport
	  }>
	| undefined
> {
	const renderer = await inputs.realpath(resolve(rendererPath)).catch(() => resolve(rendererPath))
	const definitionFile = await inputs
		.realpath(resolve(definitionPath))
		.catch(() => resolve(definitionPath))
	const queue = [renderer]
	const modules = new Map<string, RendererGraphModule>()
	while (queue.length > 0) {
		const path = queue.shift()!
		if (modules.has(path)) continue
		const module = await inputs.renderer(path)
		modules.set(path, module)
		for (const { typeOnly, target } of module.imports) {
			if (
				!typeOnly &&
				target &&
				target !== definitionFile &&
				!isParaglideGeneratedFile(target) &&
				!isInstalledDependencyPath(target) &&
				CODE_SOURCE_EXTENSIONS.has(extname(target))
			) {
				queue.push(target)
			}
		}
	}

	const definitionImports: Array<
		Readonly<{ module: RendererGraphModule; item: RendererGraphImport }>
	> = []
	const scopeModules: RendererGraphModule[] = []
	for (const module of modules.values()) {
		for (const item of module.imports) {
			if (item.typeOnly || item.target !== definitionFile) continue
			if (item.kind !== 'static') {
				throw rendererScopeError({
					rendererPath,
					definition: definitionObject,
					identity,
					message:
						'renderer may reference its server definition only through a direct static import; ' +
						`found a dynamic import in ${module.path} via ${JSON.stringify(item.specifier)}`,
				})
			}
			definitionImports.push({ module, item })
		}
		if (module.hasRendererCalls) scopeModules.push(module)
	}
	if (definitionImports.length === 0) {
		if (scopeModules.length > 0) {
			throw rendererScopeError({
				rendererPath,
				definition: definitionObject,
				identity,
				message:
					'createWorkbenchRenderer() must bind the exact directly imported descriptor; ' +
					`found a renderer scope call in ${scopeModules[0]!.path} without a server-definition import`,
			})
		}
		return undefined
	}
	if (definitionImports.length !== 1) {
		throw rendererScopeError({
			rendererPath,
			definition: definitionObject,
			identity,
			message:
				'renderer graph must have exactly one direct server definition import; found ' +
				definitionImports
					.map(({ module, item }) => `${module.path} via ${JSON.stringify(item.specifier)}`)
					.join(', '),
		})
	}
	const boundary = definitionImports[0]!
	// Only the direct server import needs the full tree for binding and range checks.
	const ast = parseStandaloneWithLang(boundary.module.source, boundary.module.path)!
	const statement = rendererImportStatement(ast, boundary.item)
	if (!statement) {
		throw new Error(
			`[workbench-semantic] cannot locate the direct server definition import: ${boundary.module.path}`,
		)
	}
	const definitionImport = readProjectionImport(statement, definitionObject, boundary.module)
	const calls = collectWorkbenchRendererCalls(ast)
	const scope = calls[0]
	if (
		scopeModules.length !== 1 ||
		calls.length !== 1 ||
		!scope ||
		!isModuleConstInitializer(ast, scope) ||
		!isExactWorkbenchRendererCall(scope, definitionImport.localName, identity.key)
	) {
		throw rendererScopeError({
			rendererPath,
			definition: definitionObject,
			identity,
			message:
				`the import in ${boundary.module.path} via ${JSON.stringify(boundary.item.specifier)} ` +
				`requires one createWorkbenchRenderer() bound to ${definitionObject.exportName}.${identity.key}`,
		})
	}

	const importers = new Map<string, Set<string>>()
	for (const module of modules.values()) {
		for (const item of module.imports) {
			if (!item.target || !modules.has(item.target)) continue
			let paths = importers.get(item.target)
			if (!paths) {
				paths = new Set()
				importers.set(item.target, paths)
			}
			paths.add(module.path)
		}
	}
	const clonePaths = new Set([boundary.module.path])
	const importerQueue = [boundary.module.path]
	while (importerQueue.length > 0) {
		for (const importer of importers.get(importerQueue.shift()!) ?? []) {
			if (clonePaths.has(importer)) continue
			clonePaths.add(importer)
			importerQueue.push(importer)
		}
	}
	if (!clonePaths.has(renderer)) {
		throw rendererScopeError({
			rendererPath,
			definition: definitionObject,
			identity,
			message: `renderer scope in ${boundary.module.path} is not statically reachable from its entry`,
		})
	}
	return Object.freeze({
		modules,
		clonePaths,
		rendererPath: renderer,
		definitionPath: definitionFile,
		definitionImport,
	})
}

/**
 * Keep renderer-scope failures actionable without widening the author contract. A coding agent
 * needs the violating import and the standard repair shape, not a second renderer API.
 */
function rendererScopeError(
	input: Readonly<{
		rendererPath: string
		definition: Definition
		identity: WorkbenchDeclarationIdentity
		message: string
	}>,
): Error {
	const descriptor = `${input.definition.exportName}.${input.identity.key}`
	return new Error(
		`[workbench-semantic] ${input.rendererPath}: renderer scope for ${descriptor}: ${input.message}. ` +
			`Bind a module-level const with createWorkbenchRenderer(${descriptor}). ` +
			'Other renderer modules can import that scope or its resources.',
	)
}

function isModuleConstInitializer(ast: Program, call: Node): boolean {
	for (const statement of ast.body as unknown as Node[]) {
		const declaration = unwrapDeclaration(statement)
		if (declaration?.type !== 'VariableDeclaration' || declaration.kind !== 'const') continue
		for (const declarator of nodes(declaration.declarations)) {
			const initializer = object(declarator.init)
			if (initializer && unwrapExpression(initializer) === call) return true
		}
	}
	return false
}

function collectWorkbenchRendererCalls(ast: Program): Node[] {
	const factories = new Set<string>()
	const namespaces = new Set<string>()
	for (const statement of ast.body as unknown as Node[]) {
		if (
			statement.type !== 'ImportDeclaration' ||
			!WORKBENCH_REACT_IMPORTS.has(literalString(statement.source) ?? '') ||
			statement.importKind === 'type'
		) {
			continue
		}
		for (const specifier of nodes(statement.specifiers)) {
			if (
				specifier.type === 'ImportSpecifier' &&
				specifier.importKind !== 'type' &&
				propertyName(specifier.imported) === 'createWorkbenchRenderer'
			) {
				const local = identifierName(specifier.local)
				if (local) factories.add(local)
			}
			if (specifier.type === 'ImportNamespaceSpecifier') {
				const local = identifierName(specifier.local)
				if (local) namespaces.add(local)
			}
		}
	}
	const calls: Node[] = []
	if (factories.size === 0 && namespaces.size === 0) return calls
	walkAst(ast, (node) => {
		if (node.type !== 'CallExpression') return
		const callee = unwrapExpression(object(node.callee) ?? {})
		if (callee.type === 'Identifier' && factories.has(String(callee.name))) {
			calls.push(node)
			return
		}
		if (callee.type === 'MemberExpression' && memberName(callee) === 'createWorkbenchRenderer') {
			const owner = unwrapExpression(object(callee.object) ?? {})
			if (owner.type === 'Identifier' && namespaces.has(String(owner.name))) calls.push(node)
		}
	})
	return calls
}

function rendererImportStatement(
	ast: Program,
	item: Readonly<{ start?: number; end?: number }>,
): Node | undefined {
	return (ast.body as unknown as Node[]).find((statement) => {
		if (
			statement.type !== 'ImportDeclaration' &&
			statement.type !== 'ExportNamedDeclaration' &&
			statement.type !== 'ExportAllDeclaration'
		) {
			return false
		}
		const source = object(statement.source)
		return source !== null && source.start === item.start && source.end === item.end
	})
}

function isExactWorkbenchRendererCall(
	call: Node,
	definitionLocalName: string,
	entryKey: string,
): boolean {
	const args = nodes(call.arguments)
	if (args.length !== 1) return false
	const descriptor = unwrapExpression(args[0]!)
	if (descriptor.type !== 'MemberExpression' || memberName(descriptor) !== entryKey) return false
	const owner = unwrapExpression(object(descriptor.object) ?? {})
	return identifierName(owner) === definitionLocalName
}

function readProjectionImport(
	statement: Node,
	definition: Definition,
	module: RendererGraphModule,
): RendererDefinitionImport {
	if (statement.type !== 'ImportDeclaration') {
		throw new Error(
			`[workbench-semantic] renderer must import ${definition.exportName} directly instead of re-exporting its server definition: ${module.path}`,
		)
	}
	const specifiers = nodes(statement.specifiers)
	const values = specifiers.filter((specifier) => specifier.importKind !== 'type')
	const value = values[0]
	const localName = identifierName(value?.local)
	if (
		statement.importKind === 'type' ||
		values.length !== 1 ||
		value?.type !== 'ImportSpecifier' ||
		!localName ||
		propertyName(value.imported) !== definition.exportName
	) {
		throw new Error(
			`[workbench-semantic] renderer import from its server definition must contain only ${definition.exportName} as a runtime value: ${module.path}`,
		)
	}
	const namedSpecifier = (specifier: Node): string => {
		const start = object(specifier.imported)?.start
		if (typeof start !== 'number' || typeof specifier.end !== 'number')
			throw new TypeError(
				`[workbench-semantic] named renderer import has no source range: ${module.path}`,
			)
		return module.source.slice(start, specifier.end)
	}
	if (typeof statement.start !== 'number')
		throw new TypeError(`[workbench-semantic] renderer import has no source range: ${module.path}`)
	return {
		start: statement.start,
		localName,
		valueSpecifier: namedSpecifier(value),
		typeSpecifiers: specifiers
			.filter((specifier) => specifier.importKind === 'type')
			.map(namedSpecifier),
	}
}

type WorkbenchSourceGraph = Required<Pick<WorkbenchSemanticProducerCompilation, 'sources' | 'i18n'>>

export type WorkbenchRuntimeGraphOptions = Readonly<{
	root: string
	entryPaths: readonly string[]
	packageMode: WorkbenchPackageMode
	skipTargets?: ReadonlySet<string>
	strict?: boolean
	cache?: Map<string, Promise<CompiledPluxelParaglideProject | undefined>>
}>

export type WorkbenchRuntimeGraphResult = WorkbenchSourceGraph &
	Readonly<{
		digest: string
		visited: ReadonlySet<string>
		typeOnlyTargets: ReadonlySet<string>
	}>

/**
 * Walks ONLY the browser runtime import closure rooted at `entryPaths`, filtering out
 * syntactically type-only imports/exports, stripping Vite query suffixes before OXC resolution,
 * hashing raw file bytes, using `workbenchPackageConditions(packageMode)`, and incorporating
 * `tsconfig.paths` / `baseUrl` when present.
 */
export async function hashWorkbenchRuntimeGraph(
	options: WorkbenchRuntimeGraphOptions,
): Promise<WorkbenchRuntimeGraphResult | undefined> {
	const strict = options.strict !== false
	const hash = createHash('sha256')
	hash.update(`workbench-runtime-graph:${BUILD_REVISION_VERSION}:${options.packageMode}\n`)
	const tsconfigPathsFingerprint = await readTsconfigPathMappingsFingerprint(options.root)
	if (tsconfigPathsFingerprint === undefined) {
		if (!strict) return undefined
		hash.update('tsconfig-paths:unreadable\n')
	} else {
		hash.update(`tsconfig-paths:${tsconfigPathsFingerprint}\n`)
	}
	const graph = await hashRuntimeSourceGraph(
		hash,
		options.root,
		options.entryPaths,
		new WorkbenchGraphInputs({ cache: options.cache, packageMode: options.packageMode }),
		{
			skipTargets: options.skipTargets,
			strict,
		},
	)
	if (!graph) return undefined
	return Object.freeze({
		digest: hash.digest('hex').slice(0, 24),
		sources: graph.sources,
		i18n: graph.i18n,
		visited: graph.visited,
		typeOnlyTargets: graph.typeOnlyTargets,
	})
}

async function readTsconfigPathMappingsFingerprint(
	root: string,
): Promise<string | null | undefined> {
	const nearestTsconfig = findNearestTsconfig(root)
	if (!nearestTsconfig) return null
	const effective = await loadEffectiveTsconfig(nearestTsconfig)
	if (!effective) return undefined
	if (!effective.paths && !effective.baseUrl) return null
	return JSON.stringify({
		baseUrl: effective.baseUrl ? normalizePackagePath(root, effective.baseUrl) : null,
		paths: effective.paths
			? {
					baseDir: normalizePackagePath(root, effective.paths.baseDir),
					entries: canonicalJsonValue(effective.paths.entries),
				}
			: null,
	})
}

async function buildRevisionFor(
	root: string,
	compatibilityRoot: string,
	owner: PluginDefinitionAddress,
	definition: Definition,
	entries: readonly Readonly<{
		descriptor: WorkbenchDeclarationIdentity
		placement?: WorkbenchPlacement
		renderer: string
	}>[],
	preparedEntries: readonly PreparedBridgeEntry[],
	inputs: WorkbenchGraphInputs,
): Promise<WorkbenchSourceGraph & Readonly<{ revision: string; runtimeRevision: string }>> {
	const canonicalDefinitionFile = await inputs
		.realpath(resolve(definition.binding.moduleId))
		.catch(() => resolve(definition.binding.moduleId))
	const runtimeHash = createHash('sha256')
	runtimeHash.update(`workbench-semantic-abi:${GENERATED_ABI_VERSION}\n`)
	runtimeHash.update(`workbench-build-revision:${BUILD_REVISION_VERSION}\n`)
	runtimeHash.update(`compat:${resolveWorkbenchFederationShared(compatibilityRoot).signature}\n`)
	runtimeHash.update(`owner:${JSON.stringify(owner)}\n`)
	runtimeHash.update(
		`definition:${relative(root, definition.binding.moduleId)}#${definition.exportName}\n`,
	)
	const tsconfigPathsFingerprint = await readTsconfigPathMappingsFingerprint(root)
	runtimeHash.update(`tsconfig-paths:${tsconfigPathsFingerprint ?? 'none'}\n`)
	for (let index = 0; index < entries.length; index += 1) {
		const entry = entries[index]!
		const prepared = preparedEntries[index]!
		runtimeHash.update(
			`entry:${JSON.stringify(entry.descriptor)}:${relative(root, entry.renderer)}:${entry.placement ? JSON.stringify(entry.placement) : 'attachment'}\n`,
		)
		runtimeHash.update(`generated:${prepared.bridgeFileName}\n`)
		runtimeHash.update(prepared.bridgeSource)
		for (const file of prepared.files) {
			runtimeHash.update(`generated:${file.fileName}\n`)
			runtimeHash.update(file.content)
		}
	}
	const runtimeRoots = [...new Set(entries.map((entry) => entry.renderer))].sort()
	const runtimeGraph = (await hashRuntimeSourceGraph(runtimeHash, root, runtimeRoots, inputs, {
		skipTargets: new Set([canonicalDefinitionFile]),
		strict: true,
	}))!
	const runtimeRevision = runtimeHash.digest('hex').slice(0, 24)

	const typeRoots = new Set<string>(runtimeGraph.typeOnlyTargets)
	if (preparedEntries.some((prepared) => prepared.hasProjection)) {
		typeRoots.add(canonicalDefinitionFile)
	}
	if (typeRoots.size === 0) {
		return Object.freeze({
			revision: runtimeRevision,
			runtimeRevision,
			sources: runtimeGraph.sources,
			i18n: runtimeGraph.i18n,
		})
	}
	const buildHash = createHash('sha256')
	buildHash.update(`runtime:${runtimeRevision}\n`)
	const typeSources = await hashTypeSurfaceGraph(
		buildHash,
		root,
		[...typeRoots].sort(),
		runtimeGraph.visited,
		inputs,
	)
	return Object.freeze({
		revision: buildHash.digest('hex').slice(0, 24),
		runtimeRevision,
		i18n: runtimeGraph.i18n,
		sources: Object.freeze([...new Set([...runtimeGraph.sources, ...typeSources])].sort()),
	})
}

async function hashRuntimeSourceGraph(
	hash: ReturnType<typeof createHash>,
	root: string,
	entryPaths: readonly string[],
	inputs: WorkbenchGraphInputs,
	options: Readonly<{
		skipTargets?: ReadonlySet<string>
		strict: boolean
	}>,
): Promise<
	| (WorkbenchSourceGraph &
			Readonly<{ visited: ReadonlySet<string>; typeOnlyTargets: ReadonlySet<string> }>)
	| undefined
> {
	const conditionSet = new Set(inputs.resolveOptions.conditionNames)
	const queue = [...entryPaths]
	const visited = new Set<string>()
	const typeOnlyTargets = new Set<string>()
	const packageMetadata = new Map<string, PackageFingerprint>()
	const dependencyQueue: PackageFingerprint[] = []
	const expandedDependencies = new Set<string>()
	const projects = new Set<CompiledPluxelParaglideProject>()
	let rootProject = inputs.i18n.get(root)
	if (!rootProject) {
		rootProject = compilePluxelParaglide(root)
		inputs.i18n.set(root, rootProject)
	}
	const preparedRoot = await rootProject
	if (preparedRoot) projects.add(preparedRoot)
	const rootPackageJson = resolve(root, 'package.json')
	if (existsSync(rootPackageJson)) {
		try {
			await readPackageFingerprint(inputs, rootPackageJson, packageMetadata, conditionSet)
		} catch (error) {
			if (!options.strict) return undefined
			throw error
		}
	}
	while (queue.length > 0 || dependencyQueue.length > 0) {
		if (queue.length === 0) {
			const dependencyPackage = dependencyQueue.shift()!
			if (expandedDependencies.has(dependencyPackage.path)) continue
			expandedDependencies.add(dependencyPackage.path)
			for (const dependency of dependencyPackage.dependencies) {
				const installedManifest = findInstalledPackageJson(dependencyPackage.root, dependency)
				let installedPackage: PackageFingerprint | undefined
				if (installedManifest) {
					try {
						installedPackage = await readPackageFingerprint(
							inputs,
							installedManifest,
							packageMetadata,
							conditionSet,
						)
					} catch (error) {
						if (!options.strict) return undefined
						throw error
					}
				}
				// Optional platform packages may be absent, including leftover package-manager
				// links whose targets were never installed on this machine. Source imports
				// still use resolveImport below and fail if the module is actually required.
				if (!installedManifest && dependencyPackage.optionalDependencies.has(dependency)) {
					dependencyPackage.resolutions.add(`${dependency}-><optional-uninstalled>`)
					continue
				}
				// A dependency declaration identifies a package, including CLI-only packages
				// and native payloads. Only a package with a runtime root promises a root import.
				let hit: { path: string; packageJsonPath?: string } | null
				try {
					hit = installedPackage?.manifestOnly
						? null
						: inputs.resolveImport(resolve(dependencyPackage.root, 'package.json'), dependency)
				} catch (error) {
					if (!options.strict) return undefined
					throw error
				}
				let childPackageJson: string | null = hit?.packageJsonPath ?? installedManifest
				if (!childPackageJson) {
					try {
						childPackageJson = resolvePackageJsonPathWithOxc(
							dependencyPackage.root,
							dependency,
							inputs.resolveOptions,
						)
					} catch (error) {
						if (!options.strict) return undefined
						throw error
					}
				}
				if (!childPackageJson) continue
				let childPackage: PackageFingerprint
				try {
					childPackage = await readPackageFingerprint(
						inputs,
						childPackageJson,
						packageMetadata,
						conditionSet,
					)
				} catch (error) {
					if (!options.strict) return undefined
					throw error
				}
				if (!hit) {
					dependencyPackage.resolutions.add(`${dependency}->${childPackage.identity}`)
					if (!FIXED_SHARED_PACKAGES.has(childPackage.name)) dependencyQueue.push(childPackage)
					continue
				}
				const resolvedPath = await inputs.realpath(hit.path).catch(() => resolve(hit.path))
				dependencyPackage.resolutions.add(
					`${dependency}->${childPackage.identity}:${normalizePackagePath(childPackage.root, resolvedPath)}`,
				)
				if (isInstalledDependencyPath(hit.path)) {
					if (!FIXED_SHARED_PACKAGES.has(childPackage.name)) dependencyQueue.push(childPackage)
				} else if (existsSync(hit.path)) {
					queue.push(hit.path)
				}
			}
			continue
		}
		const requestedFile = resolve(queue.shift()!)
		const file = await inputs.realpath(requestedFile).catch(() => requestedFile)
		if (visited.has(file) || isParaglideGeneratedFile(file) || options.skipTargets?.has(file)) {
			continue
		}
		visited.add(file)
		let bytes: Buffer
		try {
			bytes = await inputs.bytes(file)
		} catch (cause) {
			if (!options.strict) return undefined
			throw new Error(`[workbench-semantic] renderer source is unavailable: ${file}`, { cause })
		}
		const sourcePackageJson = findContainingPackageJson(file, inputs.packageDirectories)
		let sourcePackage: PackageFingerprint | undefined
		if (sourcePackageJson) {
			try {
				sourcePackage = await readPackageFingerprint(
					inputs,
					sourcePackageJson,
					packageMetadata,
					conditionSet,
				)
			} catch (error) {
				if (!options.strict) return undefined
				throw error
			}
		}
		hash.update(`file:${normalizeGraphPath(root, file, bytes, sourcePackage)}\n`)
		hash.update(bytes)
		const extracted = inputs.imports(file, bytes)
		if (extracted.parseFailed && !options.strict) return undefined
		for (const rawSpecifier of extracted.typeOnly) {
			const clean = stripQuery(rawSpecifier)
			if (!clean) continue
			const target = inputs.resolveImport(file, clean, 'types')?.path
			if (target && !isParaglideGeneratedFile(target) && existsSync(target)) {
				const realTarget = await inputs.realpath(target).catch(() => resolve(target))
				if (!isInstalledDependencyPath(realTarget)) typeOnlyTargets.add(realTarget)
			}
		}
		for (const rawSpecifier of extracted.runtime) {
			const cleanSpecifier = stripQuery(rawSpecifier)
			if (!cleanSpecifier) continue
			let project: CompiledPluxelParaglideProject | undefined
			try {
				project = await ensureParaglideForImport(cleanSpecifier, file, { cache: inputs.i18n })
			} catch (error) {
				if (!options.strict) return undefined
				throw error
			}
			if (project) projects.add(project)
			let hit: { path: string; packageJsonPath?: string } | null
			try {
				hit = inputs.resolveImport(file, cleanSpecifier)
			} catch (error) {
				if (!options.strict) return undefined
				throw error
			}
			if (!hit || isParaglideGeneratedFile(hit.path)) continue
			const resolvedPath = await inputs.realpath(hit.path).catch(() => resolve(hit.path))
			if (options.skipTargets?.has(resolvedPath)) continue
			let dependencyPackage: PackageFingerprint | undefined
			if (hit.packageJsonPath) {
				try {
					dependencyPackage = await readPackageFingerprint(
						inputs,
						hit.packageJsonPath,
						packageMetadata,
						conditionSet,
					)
				} catch (error) {
					if (!options.strict) return undefined
					throw error
				}
				dependencyPackage.resolutions.add(
					`${cleanSpecifier}->${normalizePackagePath(dependencyPackage.root, resolvedPath)}`,
				)
			}
			if (!existsSync(hit.path)) continue
			if (!isBareSpecifier(cleanSpecifier) || !isInstalledDependencyPath(hit.path)) {
				queue.push(hit.path)
			} else if (dependencyPackage && !FIXED_SHARED_PACKAGES.has(dependencyPackage.name)) {
				dependencyQueue.push(dependencyPackage)
			}
		}
	}
	hashPackageRecords(hash, 'package', packageMetadata.values())
	const projectRecords = [...projects]
		.map((project) => ({
			project,
			path: normalizeGraphPath(
				root,
				project.settingsPath,
				project.fingerprint,
				packageMetadata.get(resolve(project.packageRoot, 'package.json')),
			),
		}))
		.sort(
			(left, right) =>
				left.path.localeCompare(right.path) ||
				left.project.fingerprint.localeCompare(right.project.fingerprint),
		)
	const i18n = projectRecords.map(({ project, path }) => {
		hash.update(`paraglide:${path}:${project.fingerprint}\n`)
		return project
	})
	return Object.freeze({
		i18n: Object.freeze(i18n),
		visited,
		typeOnlyTargets,
		sources: Object.freeze(
			[
				...new Set([
					...visited,
					...packageMetadata.keys(),
					...i18n.flatMap(({ sources }) => sources),
				]),
			].sort(),
		),
	})
}

async function hashTypeSurfaceGraph(
	hash: ReturnType<typeof createHash>,
	root: string,
	typeRoots: readonly string[],
	alreadyVisited: ReadonlySet<string>,
	inputs: WorkbenchGraphInputs,
): Promise<readonly string[]> {
	const conditionSet = new Set(['types', ...inputs.resolveOptions.conditionNames])
	// Type roots and edges are already canonical. Visit them in first-discovery order.
	const queue = new Set(typeRoots)
	const sources: string[] = []
	const packageMetadata = new Map<string, PackageFingerprint>()
	for (const file of queue) {
		if (
			alreadyVisited.has(file) ||
			isParaglideGeneratedFile(file) ||
			isInstalledDependencyPath(file)
		) {
			continue
		}
		if (!existsSync(file)) continue
		sources.push(file)
		const bytes = await inputs.bytes(file).catch((): undefined => undefined)
		if (!bytes) continue
		const sourcePackageJson = findContainingPackageJson(file, inputs.packageDirectories)
		const sourcePackage = sourcePackageJson
			? await readPackageFingerprint(
					inputs,
					sourcePackageJson,
					packageMetadata,
					conditionSet,
				).catch((): undefined => undefined)
			: undefined
		hash.update(`type-file:${normalizeGraphPath(root, file, bytes, sourcePackage)}\n`)
		hash.update(bytes)
		const extracted = inputs.imports(file, bytes)
		for (const rawSpecifier of [...extracted.runtime, ...extracted.typeOnly]) {
			const clean = stripQuery(rawSpecifier)
			if (!clean) continue
			const hit = inputs.resolveImport(file, clean, 'types')
			if (!hit || isParaglideGeneratedFile(hit.path)) continue
			const resolvedPath = await inputs.realpath(hit.path).catch(() => resolve(hit.path))
			if (hit.packageJsonPath) {
				const dependencyPackage = await readPackageFingerprint(
					inputs,
					hit.packageJsonPath,
					packageMetadata,
					conditionSet,
				).catch((): undefined => undefined)
				if (dependencyPackage) {
					dependencyPackage.resolutions.add(
						`${clean}->${normalizePackagePath(dependencyPackage.root, resolvedPath)}`,
					)
				}
			}
			queue.add(resolvedPath)
		}
	}
	hashPackageRecords(hash, 'type-package', packageMetadata.values())
	return [...sources, ...packageMetadata.keys()]
}

type PackageFingerprint = {
	path: string
	root: string
	name: string
	identity: string
	metadata: string
	manifestOnly: boolean
	dependencies: readonly string[]
	optionalDependencies: ReadonlySet<string>
	resolutions: Set<string>
}

function hashPackageRecords(
	hash: ReturnType<typeof createHash>,
	prefix: 'package' | 'type-package',
	packages: Iterable<PackageFingerprint>,
): void {
	const records = Array.from(packages, ({ identity, metadata, resolutions }) => {
		const sorted = [...resolutions].sort()
		return {
			sortKey: `${identity}\0${metadata}\0${sorted.join('\0')}`,
			record: { identity, metadata, resolutions: sorted },
		}
	}).sort((left, right) => left.sortKey.localeCompare(right.sortKey))
	for (const { record } of records) hash.update(`${prefix}:${JSON.stringify(record)}\n`)
}

async function readPackageFingerprint(
	inputs: WorkbenchGraphInputs,
	packageJsonPath: string,
	packages: Map<string, PackageFingerprint>,
	conditions: ReadonlySet<string> = SOURCE_RESOLVE_CONDITIONS,
): Promise<PackageFingerprint> {
	const canonicalPath = await inputs.realpath(packageJsonPath).catch((cause) => {
		throw new Error(`[workbench-semantic] Cannot locate package manifest ${packageJsonPath}`, {
			cause,
		})
	})
	const cached = packages.get(canonicalPath)
	if (cached) return cached
	let manifest: string
	try {
		const bytes = await inputs.bytes(canonicalPath)
		manifest = bytes.toString('utf8')
	} catch (cause) {
		throw new Error(`[workbench-semantic] Cannot read package manifest ${canonicalPath}`, { cause })
	}
	let parsed: Record<string, unknown>
	try {
		const value: unknown = JSON.parse(manifest)
		if (!value || typeof value !== 'object' || Array.isArray(value))
			throw new Error('Expected a JSON object')
		parsed = value as Record<string, unknown>
	} catch (cause) {
		throw new Error(`[workbench-semantic] Invalid package manifest ${canonicalPath}`, { cause })
	}
	const name =
		typeof parsed.name === 'string' && parsed.name.length > 0 ? parsed.name : '<anonymous>'
	const version =
		typeof parsed.version === 'string' && parsed.version.length > 0 ? parsed.version : '<workspace>'
	const dependencies = [
		...new Set([
			...recordKeys(parsed.dependencies),
			...recordKeys(parsed.optionalDependencies),
			...recordKeys(parsed.peerDependencies),
		]),
	].sort()
	const metadata = canonicalPackageMetadata(parsed)
	const exports = parsed.exports
	const packageRoot = dirname(canonicalPath)
	const manifestOnly =
		exports != null
			? !hasRuntimeRootExport(exports, conditions)
			: !['main', 'module', 'browser'].some(
					(field) => typeof parsed[field] === 'string' && parsed[field] !== '',
				) &&
				!SOURCE_RESOLVE_EXTENSIONS.some((extension) =>
					existsSync(resolve(packageRoot, `index${extension}`)),
				)
	const optionalDependencies = new Set(recordKeys(parsed.optionalDependencies))
	const peers = parsed.peerDependenciesMeta
	if (peers && typeof peers === 'object') {
		for (const [peer, meta] of Object.entries(peers)) {
			if (meta?.optional === true && !recordKeys(parsed.dependencies).includes(peer))
				optionalDependencies.add(peer)
		}
	}
	const fingerprint: PackageFingerprint = {
		path: canonicalPath,
		root: dirname(canonicalPath),
		name,
		identity: `${name}@${version}`,
		metadata,
		manifestOnly,
		dependencies,
		optionalDependencies,
		resolutions: new Set(),
	}
	packages.set(canonicalPath, fingerprint)
	return fingerprint
}

const SOURCE_RESOLVE_CONDITIONS = new Set<string>(SOURCE_RESOLVE_OPTIONS.conditionNames)

/**
 * A package may export its root only to TypeScript (e.g. `@types/react`) or non-runtime conditions
 * (e.g. CSS-only `tw-animate-css` exporting only `"style"`), none of which promise a runtime root
 * import under the active resolve conditions.
 */
function hasRuntimeRootExport(
	exports: unknown,
	conditions: ReadonlySet<string> = SOURCE_RESOLVE_CONDITIONS,
): boolean {
	if (exports && typeof exports === 'object' && !Array.isArray(exports)) {
		const record = exports as Record<string, unknown>
		if (Object.keys(record).some((key) => key.startsWith('.'))) {
			return Object.hasOwn(record, '.') && hasRuntimeExportTarget(record['.'], conditions)
		}
	}
	return hasRuntimeExportTarget(exports, conditions)
}

function hasRuntimeExportTarget(target: unknown, conditions: ReadonlySet<string>): boolean {
	if (typeof target === 'string') return !/\.d\.(?:ts|mts|cts)$/.test(target)
	if (target === null) return false
	if (Array.isArray(target)) return target.some((item) => hasRuntimeExportTarget(item, conditions))
	if (target && typeof target === 'object') {
		return Object.entries(target).some(
			([condition, value]) =>
				conditions.has(condition) && hasRuntimeExportTarget(value, conditions),
		)
	}
	return false
}

function recordKeys(value: unknown): string[] {
	return value && typeof value === 'object' && !Array.isArray(value) ? Object.keys(value) : []
}

function findContainingPackageJson(file: string, cache: Map<string, string | null>): string | null {
	let current = dirname(file)
	const searched: string[] = []
	for (;;) {
		if (cache.has(current)) {
			const cached = cache.get(current) ?? null
			for (const directory of searched) cache.set(directory, cached)
			return cached
		}
		searched.push(current)
		const packageJson = resolve(current, 'package.json')
		if (existsSync(packageJson)) {
			for (const directory of searched) cache.set(directory, packageJson)
			return packageJson
		}
		const parent = dirname(current)
		if (parent === current) {
			for (const directory of searched) cache.set(directory, null)
			return null
		}
		current = parent
	}
}

function findInstalledPackageJson(start: string, packageName: string): string | null {
	let current = resolve(start)
	for (;;) {
		const packageJson = resolve(current, 'node_modules', packageName, 'package.json')
		if (existsSync(packageJson)) return packageJson
		const parent = dirname(current)
		if (parent === current) return null
		current = parent
	}
}

function canonicalPackageMetadata(manifest: Record<string, unknown>): string {
	const fields = [
		'name',
		'version',
		'type',
		'exports',
		'imports',
		'main',
		'module',
		'browser',
		'bin',
		'sideEffects',
		'dependencies',
		'optionalDependencies',
		'peerDependencies',
		'peerDependenciesMeta',
	] as const
	return JSON.stringify(
		Object.fromEntries(
			fields
				.filter((field) => Object.hasOwn(manifest, field))
				.map((field) => [
					field,
					field === 'exports'
						? canonicalPackageExports(
								manifest[field],
								Boolean(
									manifest.pluxel &&
									typeof manifest.pluxel === 'object' &&
									typeof (manifest.pluxel as Record<string, unknown>).control === 'string',
								),
							)
						: canonicalJsonValue(manifest[field]),
				]),
		),
	)
}

function canonicalPackageExports(value: unknown, controlMaterial = false): unknown {
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		return canonicalJsonValue(value)
	}
	return canonicalJsonValue(
		Object.fromEntries(
			// The generated control entry is separately content-addressed. A renderer importing it
			// contributes its actual file through the normal dependency walk.
			Object.entries(value as Record<string, unknown>).filter(
				([key]) => key !== './package.json' && (!controlMaterial || key !== './control'),
			),
		),
	)
}

function canonicalJsonValue(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(canonicalJsonValue)
	if (value && typeof value === 'object') {
		return Object.fromEntries(
			Object.entries(value as Record<string, unknown>)
				.sort(([left], [right]) => left.localeCompare(right))
				.map(([key, item]) => [key, canonicalJsonValue(item)]),
		)
	}
	return value
}

function assetImports(
	extension: string,
	bytes: Buffer,
): Readonly<{ runtime: readonly string[]; typeOnly: readonly string[]; parseFailed: boolean }> {
	if (STYLE_SOURCE_EXTENSIONS.has(extension)) {
		const content = bytes.toString('utf8')
		const runtime = [
			...[...content.matchAll(/@(?:import|use|forward)\s+(?:url\()?['"]([^'"]+)['"]/g)].map(
				(match) => match[1]!,
			),
			...[...content.matchAll(/url\(\s*['"]?([^'"\s)]+)['"]?\s*\)/g)].map((match) => match[1]!),
		].filter((specifier) => !specifier.startsWith('#') && !specifier.startsWith('data:'))
		return { runtime, typeOnly: [], parseFailed: false }
	}
	return { runtime: [], typeOnly: [], parseFailed: false }
}

function groupCodeImports(
	parsed: ParseResult,
	content: string,
	imports: readonly RendererSourceImport[],
) {
	const runtime: string[] = []
	const typeOnly: string[] = []
	for (const item of imports) {
		if (item.typeOnly) typeOnly.push(item.specifier)
		else runtime.push(item.specifier)
	}
	// TypeScript import types are absent from OXC's runtime module requests.
	if (/\bimport\s*[(/]/.test(content)) {
		walkAst(parsed.program, (node) => {
			if (node.type === 'TSImportType') {
				const specifier = literalString(node.source)
				if (specifier) typeOnly.push(specifier)
			}
		})
	}
	return { runtime, typeOnly, parseFailed: false }
}

function resolveTypeImport(
	directory: string,
	clean: string,
	options: OxcResolveOptions,
): OxcResolveResult | null {
	if (clean.startsWith('.')) {
		const base = resolve(directory, clean)
		if (/\.[cm]?jsx?$/i.test(base)) {
			const candidates = /\.mjs$/i.test(base)
				? [`${base.slice(0, -4)}.mts`, `${base.slice(0, -4)}.d.mts`, base]
				: /\.cjs$/i.test(base)
					? [`${base.slice(0, -4)}.cts`, `${base.slice(0, -4)}.d.cts`, base]
					: [
							base.replace(/\.jsx?$/i, '.ts'),
							base.replace(/\.jsx?$/i, '.tsx'),
							base.replace(/\.jsx?$/i, '.d.ts'),
							base,
						]
			for (const candidate of candidates) {
				if (existsSync(candidate)) return { path: candidate }
			}
		}
	}
	try {
		return resolveWithOxc(directory, clean, options)
	} catch {
		return null
	}
}

function isBareSpecifier(source: string): boolean {
	return !source.startsWith('.') && !source.startsWith('/') && !source.startsWith('\0')
}

function packageNameFromSpecifier(specifier: string): string {
	const parts = specifier.split('/')
	return specifier.startsWith('@') ? `${parts[0]}/${parts[1]}` : parts[0]!
}

function relativeImport(importer: string, target: string): string {
	let path = relative(dirname(importer), target).replaceAll('\\', '/')
	if (!path.startsWith('.')) path = `./${path}`
	return path
}

function declarationImport(importer: string, target: string): string {
	return relativeImport(importer, target)
		.replace(/\.(?:tsx?|jsx)$/i, '.js')
		.replace(/\.mts$/i, '.mjs')
		.replace(/\.cts$/i, '.cjs')
}

function normalizeRelativePath(input: string, label: string): string {
	const value = input.replaceAll('\\', '/')
	if (isAbsolute(value) || !value || value.split('/').some((part) => part === '..')) {
		throw new Error(`[workbench-semantic] ${label} must remain inside the build root`)
	}
	return value.replace(/^\.\//, '')
}

function normalizeGraphPath(
	root: string,
	file: string,
	content: Uint8Array | string,
	sourcePackage: PackageFingerprint | undefined,
): string {
	const path = relative(root, file).replaceAll('\\', '/')
	if (!path.startsWith('../') && path !== '..') return path
	if (sourcePackage) {
		return `package-source:${sourcePackage.identity}:${normalizePackagePath(sourcePackage.root, file)}`
	}
	return `external-source:${extname(file)}:${createHash('sha256').update(content).digest('hex')}`
}

function normalizePackagePath(packageRoot: string, file: string): string {
	if (file.startsWith(packageRoot + '/') && !file.includes('\\'))
		return file.slice(packageRoot.length + 1)
	return relative(packageRoot, file).replaceAll('\\', '/') || '.'
}

function isInstalledDependencyPath(file: string): boolean {
	return file.replaceAll('\\', '/').split('/').includes('node_modules')
}

function isImportMetaUrl(node: Node): boolean {
	const value = unwrapExpression(node)
	return (
		value.type === 'MemberExpression' &&
		memberName(value) === 'url' &&
		object(value.object)?.type === 'MetaProperty'
	)
}

function isDescriptor(value: SemanticValue): value is Descriptor {
	return (
		value !== null &&
		typeof value === 'object' &&
		'kind' in value &&
		(value.kind === 'view' ||
			value.kind === 'attachment' ||
			value.kind === 'content' ||
			value.kind === 'attachment-placement')
	)
}

function checkEntryOptions(
	moduleId: string,
	kind: string,
	options: ReadonlyMap<string, unknown>,
	allowed: readonly string[],
): void {
	for (const key of options.keys()) {
		if (!allowed.includes(key))
			throw semanticError(moduleId, `workbench.${kind}(): unsupported option "${key}"`)
	}
}

function sourcePath(
	moduleId: string,
	field: 'renderer' | 'document',
	value: SemanticValue | undefined,
): string {
	try {
		return parseWorkbenchSourcePath(field, value)
	} catch (cause) {
		throw semanticError(moduleId, cause instanceof Error ? cause.message : String(cause))
	}
}

function plainStaticValue(value: SemanticValue | undefined): unknown {
	if (!(value instanceof Map)) return value
	return Object.fromEntries([...value].map(([key, child]) => [key, plainStaticValue(child)]))
}

function placement(moduleId: string, value: SemanticValue | undefined): WorkbenchPlacement {
	try {
		const parsed = parseWorkbenchPlacement(plainStaticValue(value))
		for (const icon of collectPlacementIcons(parsed)) {
			assertWorkbenchIconGlyph(icon)
		}
		return parsed
	} catch (cause) {
		throw semanticError(moduleId, cause instanceof Error ? cause.message : String(cause))
	}
}

function isDefinition(value: SemanticValue): value is Definition {
	return Boolean(
		value &&
		typeof value === 'object' &&
		'binding' in value &&
		'entries' in value &&
		value.entries instanceof Map,
	)
}

function isDefinedEntry(value: SemanticValue): value is DefinedEntry {
	return Boolean(
		value &&
		typeof value === 'object' &&
		'definition' in value &&
		'descriptor' in value &&
		'key' in value,
	)
}

function isFunctionValue(value: SemanticValue): value is FunctionValue {
	return Boolean(
		value &&
		typeof value === 'object' &&
		'moduleId' in value &&
		'node' in value &&
		typeof value.moduleId === 'string',
	)
}

function isPrimitive(value: SemanticValue): value is string | number | boolean | null {
	return value === null || ['string', 'number', 'boolean'].includes(typeof value)
}

function assertEntryKey(id: string, key: string): void {
	if (!ENTRY_KEY.test(key) || RESERVED_ENTRY_KEYS.has(key)) {
		throw semanticError(id, `invalid Workbench entry key ${JSON.stringify(key)}`)
	}
}

function declarationName(node: Node): string | undefined {
	const declaration = object(node.declaration) ?? node
	if (!declaration) return undefined
	if (declaration.type === 'VariableDeclaration') {
		const declarations = nodes(declaration.declarations)
		return declarations.length === 1
			? (identifierName(declarations[0]?.id) ?? undefined)
			: undefined
	}
	return identifierName(declaration.id) ?? undefined
}

function unwrapDeclaration(statement: Node): Node | undefined {
	return statement.type === 'ExportNamedDeclaration' ||
		statement.type === 'ExportDefaultDeclaration'
		? (object(statement.declaration) ?? undefined)
		: statement
}

function unwrapExpression(input: Node): Node {
	let value = input
	while (
		value.type === 'TSAsExpression' ||
		value.type === 'TSSatisfiesExpression' ||
		value.type === 'TSNonNullExpression' ||
		value.type === 'ChainExpression' ||
		value.type === 'ParenthesizedExpression'
	) {
		value = object(value.expression) ?? value
	}
	return value
}

function memberName(node: Node): string | undefined {
	if (node.computed === true) return literalString(node.property) ?? undefined
	return identifierName(node.property) ?? undefined
}

function propertyName(input: unknown): string | undefined {
	return identifierName(input) ?? literalString(input) ?? undefined
}

function identifierName(input: unknown): string | null {
	const node = object(input)
	return node?.type === 'Identifier' && typeof node.name === 'string' ? node.name : null
}

function literalString(input: unknown): string | null {
	const node = object(input)
	return node?.type === 'Literal' && typeof node.value === 'string' ? node.value : null
}

function nodes(input: unknown): Node[] {
	return Array.isArray(input)
		? input.map(object).filter((value): value is Node => Boolean(value))
		: []
}

function object(input: unknown): Node | null {
	return input && typeof input === 'object' ? (input as Node) : null
}

function stripQuery(id: string): string {
	return splitQuery(id)[0]
}

function splitQuery(id: string): readonly [path: string, suffix: string] {
	const queryIndex = id.indexOf('?')
	const hashIndex = id.indexOf('#', 1)
	let index = -1
	if (queryIndex >= 0 && hashIndex >= 0) index = Math.min(queryIndex, hashIndex)
	else if (queryIndex >= 0) index = queryIndex
	else if (hashIndex >= 0) index = hashIndex
	return index < 0 ? [id, ''] : [id.slice(0, index), id.slice(index)]
}

function semanticError(id: string, message: string): Error {
	return new Error(`[workbench-semantic] ${id}: ${message}`)
}
