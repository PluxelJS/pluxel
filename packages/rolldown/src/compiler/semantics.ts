import { AsyncLocalStorage } from 'node:async_hooks'
import { lowerServiceModule, type ServiceSemanticDefinition } from '../service-semantics'
export type { ServiceSemanticDefinition } from '../service-semantics'
import MagicString from 'magic-string'
import { hasPluginSourceEntry, readSourceExportEntries } from '../source-exports'
import {
	dollarUseCall,
	findPluxelSpecMembers,
	findPluginMarker,
	frameworkBinding,
	inspectPluxelSpecInitializer,
	isLiteralTrue,
	pluginDeclarationPackages,
} from './plugin-ast'
import { bindingNames, factoryBindings } from './config-scope.ts'
import { findNearestPackageJson } from '../workspace/manifest'
import { createReadStream } from 'node:fs'
import { readFile as readSourceFile, realpath } from 'node:fs/promises'
import { dirname, extname, isAbsolute, relative, resolve, sep } from 'node:path'
import picomatch from 'picomatch'
import * as serviceControlContracts from '@pluxel/core/internal/control-manifest'
import {
	parsePluginDefinitionAddress,
	pluginDefinitionIndexKey,
	type PluginDefinitionAddress,
	type PluginEntryAddress,
} from '@pluxel/core'
import { isStartTimeoutMs, PLUGIN_LOWERING_ABI_VERSION } from '@pluxel/core/toolchain'
import type { Program } from 'oxc-parser'
import { allowOptionalQuerySuffix, type ViteCompatPlugin } from './compat.ts'
import {
	type AstNode,
	type EstreeNode,
	getNodeArrayField,
	getNodeField,
	getStaticPropertyName,
	normalizePatterns,
	parseStandaloneWithLang as parseCachedStandaloneWithLang,
	readIdentifier,
	readLiteralString,
	unwrapExpression,
	walkAst,
} from './ast.ts'
import {
	createWorkbenchSemanticLowering,
	type WorkbenchSemanticContentCompilation,
	type WorkbenchSemanticProducerCompilation,
	type WorkbenchSemanticLowering,
} from '../workbench/semantic-lowering.ts'
import { isParaglideGeneratedFile } from '../i18n/compiler.ts'
import type { WorkbenchFederationProducerPlan } from '@pluxel/core/federation'

// Inspection owns a bounded per-call read set. Builds retain their existing IO and AST cache.
type InspectionReadState = {
	files: Map<string, string>
	bytes: number
	signal?: AbortSignal
	maxFiles: number
	maxSourceBytes: number
	cacheAst?: boolean
	readSource?(file: string): Promise<string>
	failure?: Error
}
function failInspectionRead(
	state: InspectionReadState,
	message: string,
	code = 'analysis_unavailable',
): never {
	state.failure ??= Object.assign(new Error(message), { code })
	throw state.failure
}
const inspectionReads = new AsyncLocalStorage<InspectionReadState>()
function readFile(path: string, encoding: 'utf8'): Promise<string>
function readFile(path: string): Promise<Buffer>
async function readFile(path: string, encoding?: 'utf8'): Promise<string | Buffer> {
	const state = inspectionReads.getStore()
	if (!state) return encoding ? readSourceFile(path, encoding) : readSourceFile(path)
	state.signal?.throwIfAborted()
	const key = await realpath(path)
	const previous = state.files.get(key)
	if (previous === undefined && state.files.size >= state.maxFiles) {
		failInspectionRead(state, '[pluxel:inspection] source file budget exceeded')
	}
	if (state.readSource) {
		const code = await state.readSource(key).catch((cause) => {
			if (
				cause instanceof Error &&
				'code' in cause &&
				['analysis_unavailable', 'source_changed', 'aborted'].includes(String(cause.code))
			)
				state.failure ??= cause
			throw cause
		})
		if (previous !== undefined && previous !== code)
			failInspectionRead(state, `Source changed: ${key}`, 'source_changed')
		if (previous === undefined) state.bytes += Buffer.byteLength(code)
		if (state.bytes > state.maxSourceBytes)
			failInspectionRead(state, '[pluxel:inspection] source byte budget exceeded')
		state.files.set(key, code)
		return encoding ? code : Buffer.from(code)
	}
	const remaining =
		state.maxSourceBytes - state.bytes + (previous === undefined ? 0 : Buffer.byteLength(previous))
	const stream = createReadStream(path, { signal: state.signal, highWaterMark: 64 * 1024 })
	const chunks: Buffer[] = []
	let bytes = 0
	try {
		for await (const chunk of stream) {
			const buffer = chunk as Buffer
			bytes += buffer.byteLength
			if (bytes > remaining)
				failInspectionRead(state, '[pluxel:inspection] source byte budget exceeded')
			chunks.push(buffer)
		}
	} finally {
		stream.destroy()
	}
	const buffer = Buffer.concat(chunks, bytes)
	const code = buffer.toString('utf8')
	if (previous !== undefined && previous !== code) {
		failInspectionRead(
			state,
			`[pluxel:inspection] source changed during inspection: ${key}`,
			'source_changed',
		)
	}
	if (previous === undefined) state.bytes += Buffer.byteLength(code)
	state.files.set(key, code)
	return encoding ? code : buffer
}

function parseStandaloneWithLang(code: string, id: string): Program | null {
	const state = inspectionReads.getStore()
	return parseCachedStandaloneWithLang(code, id, { cache: !state || state.cacheAst === true })
}

export type PluginDependencyMode = 'required' | 'optional'

export type { PluginDefinitionAddress, PluginEntryAddress } from '@pluxel/core'

type AttachmentSite = Readonly<{
	definition: PluginDefinitionAddress
	start: number
	end: number
	callbackEnd: number
}>

export type PluginSemanticDefinition = {
	readonly className: string
	readonly kind: 'plugin' | 'abstract'
	readonly definition: PluginDefinitionAddress
	readonly requires: readonly PluginDefinitionAddress[]
	readonly optional: readonly PluginDefinitionAddress[]
	readonly attachments?: readonly PluginDefinitionAddress[]
	readonly provides?: PluginDefinitionAddress
	readonly forkable?: boolean
}

export type PluginSemantics = {
	readonly definitions: readonly PluginSemanticDefinition[]
	readonly packageDependencies: ReadonlyMap<string, PluginDependencyMode>
	readonly transformedCode?: string
}

export type PluginDefinitionArtifactKind = 'source-module' | 'built-module' | 'unreported'

export type PluginArtifactGeneration = Readonly<{
	/** Runs evaluation and classification against this generation's isolated artifact-fact view. */
	run<T>(operation: () => T): T
	/** Keeps artifact facts collected since this generation began. Idempotent after settlement. */
	commit(): void
	/** Discards this generation's artifact facts. Idempotent after settlement. */
	rollback(): void
}>

// className is the ABI call's lexical constructor binding, never the runtime display name.
type BuiltPluginDefinition = Pick<PluginSemanticDefinition, 'className' | 'definition'>

type ArtifactGenerationState = {
	status: 'active' | 'committed' | 'rolled-back'
	definitionsByModule: Map<string, ReadonlyMap<string, PluginSemanticDefinition>>
	serviceDefinitionsByModule: Map<string, readonly ServiceSemanticDefinition[]>
	dependencyNodesByModule: Map<string, readonly DependencyInventoryNode[]>
	builtDefinitionsByModule: Map<string, ReadonlyMap<string, BuiltPluginDefinition>>
	sourceContents: Map<string, string>
	/** Ambient versions captured with the candidate view when the generation began. */
	baseVersions: ReadonlyMap<string, number>
	touchedModules: Set<string>
	workbench: ReturnType<WorkbenchSemanticLowering['fork']>
}

export type PluginSemanticsPluginOptions = {
	include?: string | string[]
	exclude?: string | string[]
	/** Host root mapped to the built-in app source space. */
	root?: string
	/** Additional stable logical source spaces. Relative roots resolve from root. */
	sourceSpaces?: readonly Readonly<{ name: string; root: string }>[]
	/** Enables package export provenance and package entry/export invariants. */
	packageJsonPath?: string
	/** Fast exact-byte match against already-loaded disk content to avoid redundant disk reads. */
	matchesDisk?: (rawId: string, code: string) => boolean
}

export type PluginSemanticsCollector = {
	plugin: ViteCompatPlugin
	snapshot(): Map<string, PluginDependencyMode>
	definitions(): readonly PluginSemanticDefinition[]
	/** Concrete source declarations and bytes from the same semantic generation. */
	sourceDefinitions(): readonly (PluginSemanticDefinition &
		Readonly<{
			moduleId: string
			dependencies?: serviceControlContracts.PluginControlDependencies
		}>)[]
	/** Public service declarations selected by the Host's fixed installation plan. */
	serviceDefinitions(): readonly ServiceSemanticDefinition[]
	sourceContents(): ReadonlyMap<string, string>
	/** Resolves a lexical constructor binding using collected source or lowering ABI facts. */
	definitionForBinding(moduleId: string, local: string): PluginDefinitionAddress | undefined
	/**
	 * Classifies one definition using only exact lowering facts in the selected module closure.
	 * Built evidence requires an explicit active module closure; conflicting or absent evidence
	 * remains unreported.
	 */
	classifyDefinitionArtifact(
		definition: PluginDefinitionAddress,
		activeModules?: Iterable<string>,
	): PluginDefinitionArtifactKind
	/** Exact prelowered definition keys in the selected evaluated module closure. Toolchain-only artifact input. */
	builtDefinitionModules(activeModules: Iterable<string>): ReadonlyMap<string, ReadonlySet<string>>
	/** Begins one non-nested transaction over classification and Workbench semantic facts. */
	beginArtifactGeneration(): PluginArtifactGeneration
	/** Final canonical Workbench producer plans for this compilation. */
	workbenchPlans(): Promise<readonly WorkbenchFederationProducerPlan[]>
	/** Source-only build inputs paired with those exact canonical plans. */
	workbenchCompilations(
		definitions?: ReadonlySet<string>,
	): Promise<readonly WorkbenchSemanticProducerCompilation[]>
	/** Canonical immutable Workbench Content sets for this compilation. */
	workbenchContentCompilations(
		definitions?: ReadonlySet<string>,
	): Promise<readonly WorkbenchSemanticContentCompilation[]>
	/** Omit changedFiles for a full pass or provide all ordinary edits for this candidate. */
	invalidateWorkbench(changedFiles?: readonly string[]): void
}

type ImportBinding = {
	readonly source: string
	readonly imported: string
	readonly local: string
	readonly namespace: boolean
	readonly typeOnly: boolean
}

type RawClass = {
	readonly node: AstNode
	readonly name: string
	readonly marked: boolean
	readonly abstract: boolean
	readonly basePluginSubclass: boolean
	readonly pluginPartSubclass: boolean
	readonly marker?: AstNode
}

type RawRef = {
	readonly name: string
	readonly call: AstNode
	readonly targetType: string
}

type ModuleAnalysis = {
	readonly ast: Program
	readonly imports: Map<string, ImportBinding>
	readonly classes: Map<string, RawClass>
	readonly exports: Map<string, LocalExport>
	readonly exportAll: readonly string[]
	readonly refs: Map<string, RawRef>
	readonly exportedRefs: ReadonlySet<string>
}

type LocalExport =
	| { readonly kind: 'local'; readonly local: string }
	| { readonly kind: 'reexport'; readonly source: string; readonly imported: string }

type ClassOrigin = {
	readonly id: string
	readonly className: string
	readonly raw: RawClass
}

type PackagePlan = {
	readonly packageName: string
	readonly packageRoot: string
	readonly rootEntry: string
	readonly publicEntries: ReadonlyMap<string, string>
	readonly addresses: ReadonlyMap<string, PluginDefinitionAddress>
}

type ResolvedSourceSpace = Readonly<{
	name: string
	realRoot: string
	depth: number
}>

type Replacement = { readonly start: number; readonly end: number; readonly text: string }
type PartOwnerFacts = Readonly<{
	readonly className: string
	readonly occurrences: readonly Readonly<{ fieldName: string; partName: string }>[]
}>
type PartOptionalFacts = Readonly<{
	readonly className: string
	readonly optional: readonly PluginDefinitionAddress[]
	readonly attachments?: readonly PluginDefinitionAddress[]
}>
type PartRequiredFacts = Readonly<{
	readonly className: string
	readonly requires: readonly PluginDefinitionAddress[]
}>
type DependencyInventoryNode = Readonly<{
	readonly key: string
	readonly kind: 'plugin' | 'part'
	readonly requires: readonly PluginDefinitionAddress[]
	readonly optional: readonly PluginDefinitionAddress[]
	readonly attachments?: readonly PluginDefinitionAddress[]
	readonly parts: readonly (string | undefined)[]
	readonly forkable?: boolean
}>

const TOOLCHAIN_PACKAGES = new Set(['@pluxel/core/toolchain'])
const SOURCE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'] as const

/**
 * One pass owns Plugin declaration provenance, constructor DI facts, Plugin refs and package
 * dependency metadata. It deliberately has no loader/resolver fallback for absent packages.
 */
export function createSemanticsPlugin(
	options: PluginSemanticsPluginOptions = {},
): PluginSemanticsCollector {
	const include = normalizePatterns(options.include, [
		'**/*.ts',
		'**/*.tsx',
		'**/*.mts',
		'**/*.cts',
		'**/*.js',
		'**/*.jsx',
		'**/*.mjs',
		'**/*.cjs',
	])
	const exclude = normalizePatterns(options.exclude, ['**/*.d.*'])
	const includedPluginModule = picomatch(include, { dot: true })
	const excludedPluginModule = picomatch(exclude, { dot: true })
	const sourceRoot = resolve(options.root ?? process.cwd())
	const workbenchLowering = createWorkbenchSemanticLowering(sourceRoot)
	const definitionsByModule = new Map<string, ReadonlyMap<string, PluginSemanticDefinition>>()
	const serviceDefinitionsByModule = new Map<string, readonly ServiceSemanticDefinition[]>()
	const builtDefinitionsByModule = new Map<string, ReadonlyMap<string, BuiltPluginDefinition>>()
	const sourceContents = new Map<string, string>()
	const artifactModuleVersions = new Map<string, number>()
	const artifactGenerationContext = new AsyncLocalStorage<ArtifactGenerationState>()
	const dependencyNodesByModule = new Map<string, readonly DependencyInventoryNode[]>()
	const requiredImports = new Map<string, Set<string>>()
	const packageOwnerCache = new Map<string, Promise<string | undefined>>()
	const inferredPackagePlans = new Map<string, Promise<PackagePlan | undefined>>()
	const sourceFileRealpaths = new Map<string, Promise<string>>()
	let resolvedSourceSpaces: Promise<readonly ResolvedSourceSpace[]> | undefined
	let packagePlan: PackagePlan | undefined
	let activeArtifactGeneration: ArtifactGenerationState | undefined

	const ambientFacts = {
		definitionsByModule,
		serviceDefinitionsByModule,
		dependencyNodesByModule,
		builtDefinitionsByModule,
		sourceContents,
	}

	const withActiveArtifactFacts = (
		moduleId: string,
		fn: (facts: typeof ambientFacts, key: string) => void,
		onlyIf?: (facts: typeof ambientFacts, key: string) => boolean,
	): void => {
		const key = semanticModuleKey(moduleId)
		const generation = artifactGenerationContext.getStore()
		if (generation) {
			// Async work may outlive settlement. It must never fall through into the ambient facts or
			// a later generation merely because its original generation has already closed.
			if (generation !== activeArtifactGeneration || generation.status !== 'active') return
			if (onlyIf && !onlyIf(generation, key)) return
			fn(generation, key)
			generation.touchedModules.add(key)
			return
		}
		if (onlyIf && !onlyIf(ambientFacts, key)) return
		fn(ambientFacts, key)
		artifactModuleVersions.set(key, (artifactModuleVersions.get(key) ?? 0) + 1)
	}

	const currentArtifactFacts = (): Readonly<{
		definitionsByModule: ReadonlyMap<string, ReadonlyMap<string, PluginSemanticDefinition>>
		serviceDefinitionsByModule: ReadonlyMap<string, readonly ServiceSemanticDefinition[]>
		dependencyNodesByModule: ReadonlyMap<string, readonly DependencyInventoryNode[]>
		builtDefinitionsByModule: ReadonlyMap<string, ReadonlyMap<string, BuiltPluginDefinition>>
		sourceContents: ReadonlyMap<string, string>
	}> => {
		const generation = artifactGenerationContext.getStore()
		return generation === activeArtifactGeneration && generation?.status === 'active'
			? generation
			: ambientFacts
	}

	const dependencyInventory = () => {
		const inventory = new Map<string, DependencyInventoryNode>()
		for (const nodes of currentArtifactFacts().dependencyNodesByModule.values()) {
			for (const node of nodes) inventory.set(node.key, node)
		}
		return inventory
	}

	const currentWorkbench = (): WorkbenchSemanticLowering => {
		const generation = artifactGenerationContext.getStore()
		return generation === activeArtifactGeneration && generation?.status === 'active'
			? generation.workbench.lowering
			: workbenchLowering
	}

	const clearModule = (
		id: string,
		update?: ReturnType<WorkbenchSemanticLowering['beginUpdate']>,
		clearSourceOverride = false,
	): void => {
		if (update) {
			if (!update.remove()) return
		} else currentWorkbench().remove(id)
		withActiveArtifactFacts(id, (facts, key) => {
			if (clearSourceOverride) facts.sourceContents.delete(key)
			facts.serviceDefinitionsByModule.delete(key)
			clearArtifactModuleFacts(facts.definitionsByModule, facts.builtDefinitionsByModule, id)
			facts.dependencyNodesByModule.delete(key)
		})
	}

	const recordSourceOverride = async (
		rawId: string,
		id: string,
		code: string,
		isStillCurrent?: () => boolean,
	): Promise<void> => {
		if (
			rawId.startsWith('\0') ||
			rawId.startsWith('/@id/') ||
			!isAbsolute(id) ||
			/(?:^|\/)node_modules\//.test(id) ||
			/[?&](?:raw|url|worker|sharedworker)(?:&|$)/.test(rawId) ||
			isParaglideGeneratedFile(id)
		) {
			return
		}
		if (options.matchesDisk?.(rawId, code)) {
			withActiveArtifactFacts(
				id,
				(facts, key) => {
					facts.sourceContents.delete(key)
				},
				(facts, key) => facts.sourceContents.has(key),
			)
			return
		}
		const disk = await readFile(id, 'utf8').catch((): undefined => undefined)
		if (isStillCurrent && !isStillCurrent()) return
		if (disk !== undefined && disk !== code) {
			withActiveArtifactFacts(id, (facts, key) => {
				facts.sourceContents.set(key, code)
			})
		} else {
			withActiveArtifactFacts(
				id,
				(facts, key) => {
					facts.sourceContents.delete(key)
				},
				(facts, key) => facts.sourceContents.has(key),
			)
		}
	}

	const plugin: ViteCompatPlugin = {
		name: 'pluxel:semantics',
		enforce: 'pre',
		configureVitest({ defineCacheKeyGenerator }) {
			defineCacheKeyGenerator(() => `pluxel:plugin-lowering:${PLUGIN_LOWERING_ABI_VERSION}`)
		},
		async buildStart() {
			if (activeArtifactGeneration) {
				this.error(
					'[pluxel:semantics] cannot reset semantic facts with an active artifact generation',
				)
			}
			workbenchLowering.reset()
			definitionsByModule.clear()
			serviceDefinitionsByModule.clear()
			builtDefinitionsByModule.clear()
			sourceContents.clear()
			artifactModuleVersions.clear()
			dependencyNodesByModule.clear()
			requiredImports.clear()
			packageOwnerCache.clear()
			inferredPackagePlans.clear()
			sourceFileRealpaths.clear()
			resolvedSourceSpaces = resolveSourceSpaces(sourceRoot, options.sourceSpaces)
			await resolvedSourceSpaces
			packagePlan = options.packageJsonPath
				? await createPackagePlan(options.packageJsonPath, (message) => this.error(message))
				: undefined
		},
		watchChange(id, change) {
			// Invalidate both transformed definitions and lazily read imports. Deletion also
			// withdraws ownership; ordinary changes retain it until a successful transform, while
			// clearing any preprocessed source override so type-only edits do not shadow disk.
			if (change.event === 'delete') clearModule(id, undefined, true)
			else {
				currentWorkbench().invalidate(id)
				withActiveArtifactFacts(id, (facts, key) => {
					facts.sourceContents.delete(key)
				})
			}
		},
		transform: {
			filter: {
				id: {
					include: [
						'**/*.ts',
						'**/*.tsx',
						'**/*.mts',
						'**/*.cts',
						'**/*.js',
						'**/*.jsx',
						'**/*.mjs',
						'**/*.cjs',
					].map(allowOptionalQuerySuffix),
					exclude: ['**/*.d.ts', '**/*.d.mts', '**/*.d.cts'].map(allowOptionalQuerySuffix),
				},
			},
			async handler(code, rawId) {
				const id = stripQuery(rawId)
				if (!includedPluginModule(id) || excludedPluginModule(id)) {
					if (
						!/\b(?:defineServiceRef|installRootService|installScopeService|installOwnerViewService)\b/.test(
							code,
						)
					)
						return null
					await recordSourceOverride(rawId, id, code)
					resolvedSourceSpaces ??= resolveSourceSpaces(sourceRoot, options.sourceSpaces)
					const lowered = await lowerServiceModule({
						code,
						id,
						resolve: async (source) => {
							const resolved = await this.resolve(source, id, { skipSelf: true })
							return resolved?.id
						},
						readSource: (path) => readFile(path, 'utf8'),
						canonicalSourceEntry: async (path) =>
							canonicalSourceEntry(path, await resolvedSourceSpaces!, sourceFileRealpaths),
						controlContracts: serviceControlContracts,
						error: (message) => this.error(message),
					})
					withActiveArtifactFacts(id, (facts, key) => {
						if (lowered.services.length === 0) facts.serviceDefinitionsByModule.delete(key)
						else facts.serviceDefinitionsByModule.set(key, lowered.services)
					})
					if (lowered.replacements.length === 0) return null
					const output = new MagicString(code)
					for (const replacement of lowered.replacements)
						output.overwrite(replacement.start, replacement.end, replacement.text)
					const imports = [
						lowered.hasDefinitions
							? '__defineServiceDefinition as __pluxelDefineServiceDefinition'
							: undefined,
						lowered.hasRefs ? '__defineServiceRef as __pluxelDefineServiceRef' : undefined,
					].filter(Boolean)
					output.prepend(`import { ${imports.join(', ')} } from '@pluxel/core/toolchain';\n`)
					return { code: output.toString(), map: output.generateMap({ hires: true }) }
				}

				// Reserve before any asynchronous disk/provenance/resolution work, not just collect().
				const update = currentWorkbench().beginUpdate(id)
				await recordSourceOverride(rawId, id, code, update.isCurrent)
				const mightContainBuiltFacts = code.includes('__setPluginDefinition')
				// Installed JavaScript may carry our compiled ABI. Observe those exact facts without
				// treating ordinary dependency source as a Plugin authoring compilation.
				const mightContainSourceFacts = !/(?:^|\/)node_modules\//.test(id) && semanticHint(code)
				if (!mightContainBuiltFacts && !mightContainSourceFacts) {
					clearModule(id, update)
					return null
				}
				const ast = parseStandaloneWithLang(code, id)
				if (!ast) this.error(`[pluxel:semantics] failed to parse ${id}`)
				if (mightContainBuiltFacts) {
					const builtDefinitions = extractPreloweredDefinitions(ast)
					if (builtDefinitions.size > 0) {
						if (!update.remove()) return null
						withActiveArtifactFacts(id, (facts, key) => {
							facts.serviceDefinitionsByModule.delete(key)
							replaceBuiltModuleDefinitions(
								facts.definitionsByModule,
								facts.builtDefinitionsByModule,
								id,
								builtDefinitions,
							)
							facts.dependencyNodesByModule.delete(key)
						})
						return null
					}
				}
				if (
					code.includes('// [pluxel-plugin-semantics] Injected facts') ||
					!mightContainSourceFacts
				) {
					clearModule(id, update)
					return null
				}
				const analysis = analyzeModule(ast)
				const needsPluginPlan = analysis.classes.size > 0 || analysis.refs.size > 0
				const inferredPackagePlan =
					packagePlan || !needsPluginPlan
						? undefined
						: await inferPackagePlan(id, packageOwnerCache, inferredPackagePlans, (message) =>
								this.error(message),
							)
				const activePackagePlan = packagePlan ?? inferredPackagePlan
				resolvedSourceSpaces ??= resolveSourceSpaces(sourceRoot, options.sourceSpaces)
				const addresses = !needsPluginPlan
					? EMPTY_ADDRESSES
					: packagePlan
						? packagePlan.addresses
						: await sourceAddresses(
								analysis,
								id,
								resolvedSourceSpaces,
								sourceFileRealpaths,
								inferredPackagePlan?.addresses,
							)
				const result = await lowerModule({
					analysis,
					code,
					id,
					sourceRoot,
					sourceSpaces: resolvedSourceSpaces,
					sourceFileRealpaths,
					addresses,
					packagePlan: activePackagePlan,
					strictPackagePlan: Boolean(packagePlan),
					error: (message) => this.error(message),
					resolve: async (source) => {
						const resolved = await this.resolve(source, id, { skipSelf: true })
						if (!resolved?.id || resolved.external) return undefined
						const stripped = stripQuery(resolved.id)
						return isAbsolute(stripped) ? stripped : undefined
					},
				})

				const accepted = await update.collect({
					id,
					code,
					ast,
					owners: result.definitions
						.filter((definition) => definition.kind === 'plugin')
						.map((definition) => ({
							className: definition.className,
							definition: definition.definition,
						})),
					resolve: async (source) => {
						const resolved = await this.resolve(source, id, { skipSelf: true })
						if (!resolved?.id || resolved.external) return undefined
						const stripped = stripQuery(resolved.id)
						return isAbsolute(stripped) ? stripped : undefined
					},
				})
				if (!accepted) return result.code === code ? null : { code: result.code, map: result.map }
				withActiveArtifactFacts(id, (facts, key) => {
					if (result.services.length === 0) facts.serviceDefinitionsByModule.delete(key)
					else facts.serviceDefinitionsByModule.set(key, result.services)
					replaceSourceModuleDefinitions(
						facts.definitionsByModule,
						facts.builtDefinitionsByModule,
						id,
						result.definitions,
					)
					if (result.dependencyInventory.length === 0) facts.dependencyNodesByModule.delete(key)
					else facts.dependencyNodesByModule.set(key, result.dependencyInventory)
				})
				if (result.requiredSources.size > 0) {
					requiredImports.set(id, result.requiredSources)
					requiredImports.set(rawId, result.requiredSources)
				}
				return result.code === code ? null : { code: result.code, map: result.map }
			},
		},
		resolveId(source, importer) {
			if (!packagePlan || !importer) return null
			if (!requiredImports.get(stripQuery(importer))?.has(source)) return null
			return { id: source, external: true }
		},
		buildEnd() {
			if (packagePlan) {
				for (const definition of collectedSemanticDefinitions(
					currentArtifactFacts().definitionsByModule,
				)) {
					if (definition.definition.entry.kind !== 'source-entry') continue
					this.error(
						`[pluxel:plugin-package] ${definition.className} was not mapped to a public package export`,
					)
				}
			}
		},
	}

	return {
		plugin,
		snapshot: () =>
			collectReachablePackageDependencies(dependencyInventory(), packagePlan?.packageName),
		definitions: () => collectedSemanticDefinitions(currentArtifactFacts().definitionsByModule),
		sourceDefinitions: () => {
			const inventory = packagePlan ? dependencyInventory() : undefined
			return [...currentArtifactFacts().definitionsByModule].flatMap(([moduleId, definitions]) =>
				[...definitions.values()].map((definition) => {
					const source = Object.assign({}, definition, { moduleId })
					if (!inventory || definition.kind !== 'plugin') return source
					const dependencies = packageDefinitionDependencies(
						inventory,
						originKey(moduleId, definition.className),
						definition.provides,
					)
					return Object.assign(source, { dependencies })
				}),
			)
		},
		serviceDefinitions: () => {
			const definitions = new Map<string, ServiceSemanticDefinition>()
			for (const sources of currentArtifactFacts().serviceDefinitionsByModule.values())
				for (const source of sources)
					if (
						source.definition.entry.kind !== 'source-entry' ||
						source.definition.entry.sourceSpace !== 'package'
					)
						definitions.set(pluginDefinitionIndexKey(source.definition), source)
			return [...definitions.values()]
		},
		sourceContents: () => new Map(currentArtifactFacts().sourceContents),
		definitionForBinding: (moduleId, local) => {
			const facts = currentArtifactFacts()
			const key = semanticModuleKey(moduleId)
			const matches = [
				...(facts.definitionsByModule.get(key)?.values() ?? []),
				...(facts.builtDefinitionsByModule.get(key)?.values() ?? []),
			].filter((definition) => definition.className === local)
			if (matches.length > 1)
				throw new Error(`[pluxel:semantics] ambiguous Plugin definition binding: ${key}#${local}`)
			return matches[0]?.definition
		},
		classifyDefinitionArtifact: (definition, activeModules) => {
			const facts = currentArtifactFacts()
			return classifyCollectedDefinitionArtifact(
				facts.definitionsByModule,
				facts.builtDefinitionsByModule,
				definition,
				activeModules,
			)
		},
		builtDefinitionModules: (activeModules) => {
			const built = currentArtifactFacts().builtDefinitionsByModule
			if (built.size === 0) return new Map()
			const isActive = createActiveModuleMatcher(activeModules)
			const matched = new Map<string, Set<string>>()
			for (const [moduleId, definitions] of built) {
				if (isActive(moduleId)) matched.set(moduleId, new Set(definitions.keys()))
			}
			return matched
		},
		beginArtifactGeneration: () => {
			if (activeArtifactGeneration) {
				throw new Error('[pluxel:semantics] artifact generation is already active')
			}
			const generation: ArtifactGenerationState = {
				status: 'active',
				definitionsByModule: new Map(definitionsByModule),
				serviceDefinitionsByModule: new Map(serviceDefinitionsByModule),
				dependencyNodesByModule: new Map(dependencyNodesByModule),
				builtDefinitionsByModule: new Map(builtDefinitionsByModule),
				sourceContents: new Map(sourceContents),
				baseVersions: new Map(artifactModuleVersions),
				touchedModules: new Set(),
				workbench: workbenchLowering.fork(),
			}
			activeArtifactGeneration = generation
			const settle = (rollback: boolean): void => {
				if (generation.status !== 'active') return
				if (activeArtifactGeneration !== generation) {
					throw new Error('[pluxel:semantics] artifact generation is no longer active')
				}
				generation.status = rollback ? 'rolled-back' : 'committed'
				activeArtifactGeneration = undefined
				if (rollback) return
				const committedModules: string[] = []
				for (const moduleKey of new Set([
					...generation.touchedModules,
					...generation.workbench.changedModules(),
				])) {
					const baseVersion = generation.baseVersions.get(moduleKey) ?? 0
					// A later ambient transform/watch event owns this key. Preserve it instead of
					// publishing the generation's older candidate fact over newer external state.
					if ((artifactModuleVersions.get(moduleKey) ?? 0) !== baseVersion) continue
					copyArtifactModuleFacts(
						definitionsByModule,
						builtDefinitionsByModule,
						generation.definitionsByModule,
						generation.builtDefinitionsByModule,
						moduleKey,
					)
					const source = generation.sourceContents.get(moduleKey)
					const services = generation.serviceDefinitionsByModule.get(moduleKey)
					if (services === undefined) serviceDefinitionsByModule.delete(moduleKey)
					else serviceDefinitionsByModule.set(moduleKey, services)
					const nodes = generation.dependencyNodesByModule.get(moduleKey)
					if (nodes === undefined) dependencyNodesByModule.delete(moduleKey)
					else dependencyNodesByModule.set(moduleKey, nodes)
					if (source === undefined) sourceContents.delete(moduleKey)
					else sourceContents.set(moduleKey, source)
					artifactModuleVersions.set(moduleKey, baseVersion + 1)
					committedModules.push(moduleKey)
				}
				generation.workbench.commit(committedModules)
			}
			return Object.freeze({
				run: <T>(operation: () => T): T => {
					if (generation.status !== 'active' || activeArtifactGeneration !== generation) {
						throw new Error('[pluxel:semantics] artifact generation is already settled')
					}
					return artifactGenerationContext.run(generation, operation)
				},
				commit: () => settle(false),
				rollback: () => settle(true),
			})
		},
		workbenchPlans: () => currentWorkbench().plans(),
		workbenchCompilations: (definitions) => currentWorkbench().compilations(definitions),
		workbenchContentCompilations: (definitions) =>
			currentWorkbench().contentCompilations(definitions),
		invalidateWorkbench: (files) => currentWorkbench().invalidateArtifacts(files),
	}
}

function replaceSourceModuleDefinitions(
	definitionsByModule: Map<string, ReadonlyMap<string, PluginSemanticDefinition>>,
	builtDefinitionsByModule: Map<string, ReadonlyMap<string, BuiltPluginDefinition>>,
	moduleId: string,
	definitions: readonly PluginSemanticDefinition[],
): void {
	const moduleKey = semanticModuleKey(moduleId)
	builtDefinitionsByModule.delete(moduleKey)
	if (definitions.length === 0) {
		definitionsByModule.delete(moduleKey)
		return
	}
	definitionsByModule.set(
		moduleKey,
		new Map(definitions.map((definition) => [definitionKey(definition.definition), definition])),
	)
}

function replaceBuiltModuleDefinitions(
	definitionsByModule: Map<string, ReadonlyMap<string, PluginSemanticDefinition>>,
	builtDefinitionsByModule: Map<string, ReadonlyMap<string, BuiltPluginDefinition>>,
	moduleId: string,
	definitions: ReadonlyMap<string, BuiltPluginDefinition>,
): void {
	const moduleKey = semanticModuleKey(moduleId)
	definitionsByModule.delete(moduleKey)
	builtDefinitionsByModule.set(moduleKey, new Map(definitions))
}

function clearArtifactModuleFacts(
	definitionsByModule: Map<string, ReadonlyMap<string, PluginSemanticDefinition>>,
	builtDefinitionsByModule: Map<string, ReadonlyMap<string, BuiltPluginDefinition>>,
	moduleId: string,
): void {
	const moduleKey = semanticModuleKey(moduleId)
	definitionsByModule.delete(moduleKey)
	builtDefinitionsByModule.delete(moduleKey)
}

function copyArtifactModuleFacts(
	targetDefinitions: Map<string, ReadonlyMap<string, PluginSemanticDefinition>>,
	targetBuiltDefinitions: Map<string, ReadonlyMap<string, BuiltPluginDefinition>>,
	sourceDefinitions: ReadonlyMap<string, ReadonlyMap<string, PluginSemanticDefinition>>,
	sourceBuiltDefinitions: ReadonlyMap<string, ReadonlyMap<string, BuiltPluginDefinition>>,
	moduleKey: string,
): void {
	targetDefinitions.delete(moduleKey)
	targetBuiltDefinitions.delete(moduleKey)
	const definitions = sourceDefinitions.get(moduleKey)
	const builtDefinitions = sourceBuiltDefinitions.get(moduleKey)
	if (definitions) targetDefinitions.set(moduleKey, definitions)
	if (builtDefinitions) targetBuiltDefinitions.set(moduleKey, builtDefinitions)
}

function collectedSemanticDefinitions(
	definitionsByModule: ReadonlyMap<string, ReadonlyMap<string, PluginSemanticDefinition>>,
): PluginSemanticDefinition[] {
	const byDefinition = new Map<string, PluginSemanticDefinition>()
	for (const definitions of definitionsByModule.values()) {
		for (const [key, definition] of definitions) byDefinition.set(key, definition)
	}
	return [...byDefinition.values()]
}

function createActiveModuleMatcher(activeModules: Iterable<string>): (moduleId: string) => boolean {
	const directSet = activeModules instanceof Set ? activeModules : undefined
	let normalized: Set<string> | undefined
	return (moduleId: string): boolean => {
		if (directSet?.has(moduleId)) return true
		normalized ??= new Set(Array.from(activeModules, semanticModuleKey))
		return normalized.has(moduleId)
	}
}

function classifyCollectedDefinitionArtifact(
	definitionsByModule: ReadonlyMap<string, ReadonlyMap<string, PluginSemanticDefinition>>,
	builtDefinitionsByModule: ReadonlyMap<string, ReadonlyMap<string, BuiltPluginDefinition>>,
	definition: PluginDefinitionAddress,
	activeModules: Iterable<string> | undefined,
): PluginDefinitionArtifactKind {
	const key = definitionKey(definition)
	const isActive =
		activeModules === undefined ? undefined : createActiveModuleMatcher(activeModules)
	let source = false
	let built = false
	for (const [moduleId, definitions] of definitionsByModule) {
		if (definitions.has(key) && (isActive === undefined || isActive(moduleId))) {
			source = true
			break
		}
	}
	for (const [moduleId, definitions] of builtDefinitionsByModule) {
		if (definitions.has(key) && (isActive === undefined || isActive(moduleId))) {
			built = true
			break
		}
	}
	if (activeModules === undefined && built) return 'unreported'
	if (source === built) return 'unreported'
	return source ? 'source-module' : 'built-module'
}

function extractPreloweredDefinitions(ast: Program): ReadonlyMap<string, BuiltPluginDefinition> {
	const imports = collectImports(ast)
	const definitions = new Map<string, BuiltPluginDefinition>()
	walkAst(ast, (node) => {
		if (
			node.type !== 'CallExpression' ||
			!isToolchainCall(node, '__setPluginDefinition', imports)
		) {
			return
		}
		const args = arrayOf(node.arguments).map((argument) => argument as AstNode)
		if (
			args.length !== 2 ||
			args.some((argument) => argument.type === 'SpreadElement') ||
			!readIdentifier(args[0])
		) {
			return
		}
		const payload = readStaticJsonValue(args[1], new Set(['abiVersion', 'kind', 'definition']))
		if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return
		const record = payload as Readonly<Record<string, unknown>>
		if (
			record.abiVersion !== PLUGIN_LOWERING_ABI_VERSION ||
			(record.kind !== 'plugin' && record.kind !== 'abstract')
		) {
			return
		}
		try {
			const definition = parsePluginDefinitionAddress(record.definition)
			definitions.set(definitionKey(definition), {
				className: readIdentifier(args[0])!,
				definition,
			})
		} catch {
			// An invalid or non-static payload is not positive artifact evidence.
		}
	})
	return definitions
}

const UNREADABLE_STATIC_VALUE = Symbol('unreadable-static-value')

function readStaticJsonValue(
	node: AstNode | undefined,
	selectedKeys?: ReadonlySet<string>,
): unknown | typeof UNREADABLE_STATIC_VALUE {
	if (!node) return UNREADABLE_STATIC_VALUE
	if (node.type === 'TemplateLiteral' && arrayOf(node.expressions).length === 0) {
		const quasis = arrayOf(node.quasis)
		if (quasis.length !== 1) return UNREADABLE_STATIC_VALUE
		const value = (quasis[0] as AstNode).value as { cooked?: unknown } | undefined
		return typeof value?.cooked === 'string' ? value.cooked : UNREADABLE_STATIC_VALUE
	}
	if (node.type === 'Literal') {
		return node.value === null ||
			typeof node.value === 'string' ||
			typeof node.value === 'number' ||
			typeof node.value === 'boolean'
			? node.value
			: UNREADABLE_STATIC_VALUE
	}
	if (node.type === 'ArrayExpression') {
		const values: unknown[] = []
		for (const rawElement of arrayOf(node.elements)) {
			const element = rawElement as AstNode | null
			if (!element || element.type === 'SpreadElement') return UNREADABLE_STATIC_VALUE
			const value = readStaticJsonValue(element)
			if (value === UNREADABLE_STATIC_VALUE) return UNREADABLE_STATIC_VALUE
			values.push(value)
		}
		return values
	}
	if (node.type !== 'ObjectExpression') return UNREADABLE_STATIC_VALUE
	const record: Record<string, unknown> = Object.create(null) as Record<string, unknown>
	for (const rawProperty of arrayOf(node.properties)) {
		const property = rawProperty as AstNode
		// Computed keys and spreads could overwrite the evidence fields.
		if (property.type !== 'Property' || property.computed === true) {
			return UNREADABLE_STATIC_VALUE
		}
		const key = propertyName(property.key)
		if (selectedKeys && key && !selectedKeys.has(key)) continue
		if (
			property.type !== 'Property' ||
			property.computed === true ||
			property.kind === 'get' ||
			property.kind === 'set' ||
			property.method === true ||
			property.shorthand === true
		) {
			return UNREADABLE_STATIC_VALUE
		}
		if (!key || key === '__proto__' || Object.hasOwn(record, key)) {
			return UNREADABLE_STATIC_VALUE
		}
		const value = readStaticJsonValue(property.value as AstNode | undefined)
		if (value === UNREADABLE_STATIC_VALUE) return UNREADABLE_STATIC_VALUE
		record[key] = value
	}
	return record
}

function isToolchainCall(
	call: AstNode,
	importedName: string,
	imports: ReadonlyMap<string, ImportBinding>,
): boolean {
	const callee = call.callee as AstNode | undefined
	if (callee?.type === 'Identifier') {
		const binding = imports.get(readIdentifier(callee) ?? '')
		return Boolean(
			binding &&
			!binding.namespace &&
			!binding.typeOnly &&
			binding.imported === importedName &&
			TOOLCHAIN_PACKAGES.has(binding.source),
		)
	}
	if (callee?.type !== 'MemberExpression' || propertyName(callee.property) !== importedName) {
		return false
	}
	const binding = imports.get(readIdentifier(callee.object) ?? '')
	return Boolean(binding?.namespace && !binding.typeOnly && TOOLCHAIN_PACKAGES.has(binding.source))
}

/** Pure AST view used by focused tests and diagnostics. */
export function analyzePluginSemantics(
	ast: Program,
	options: { id?: string; root?: string } = {},
): PluginSemantics {
	const id = resolve(options.id ?? 'src/plugin.ts')
	const root = resolve(options.root ?? dirname(id))
	const analysis = analyzeModule(ast)
	const addresses = lexicalSourceAddresses(analysis, id, root)
	const definitions: PluginSemanticDefinition[] = []
	const error = (message: string): never => {
		throw new Error(message)
	}
	for (const raw of analysis.classes.values()) {
		validateCallerViewPrivateBrand(raw, analysis, id, error)
		validateCallerViewCallableFields(raw, analysis, id, error)
		validateCallerViewDeclaredFields(raw, analysis, id, error)
		if (raw.marked && raw.abstract) {
			error(`[pluxel:plugin-marker] ${id} abstract class ${raw.name} must not use @Plugin`)
		}
		if (raw.marked && raw.pluginPartSubclass) {
			error(
				`[pluxel:plugin-part] ${id} ${raw.name} must not use @Plugin; PluginPart has no graph identity`,
			)
		}
		const occurrences = partOccurrences(raw, analysis, id, error)
		if (raw.pluginPartSubclass) validatePluginPartConstructor(raw, id, error)
		const spec = extractPluxelSpec(raw, analysis, occurrences, id, error)
		if (raw.marked) validateMarker(raw, id, analysis, error)
		if (!raw.marked && !raw.abstract) continue
		const definition = addresses.get(originKey(id, raw.name))
		if (!definition) continue
		definitions.push({
			className: raw.name,
			kind: raw.marked ? 'plugin' : 'abstract',
			definition,
			requires: [],
			optional: [],
			...(spec.forkable ? { forkable: true } : {}),
		})
	}
	return { definitions, packageDependencies: new Map() }
}

/** Internal source facts used by the build pass and offline project inspection. */
export type InspectedSemanticOwner = Readonly<{
	key: string
	moduleId: string
	className: string
	kind: 'plugin' | 'abstract' | 'part'
	start: number
	end: number
	requires: readonly PluginDefinitionAddress[]
	optional: readonly PluginDefinitionAddress[]
	attachments: readonly AttachmentSite[]
	parts: readonly Readonly<{
		fieldName: string
		partName: string
		target?: Readonly<{ moduleId: string; className: string }>
		start: number
		end: number
	}>[]
}>

export type InspectedPluginPackage = Readonly<{
	packageName: string
	packageDependencies: ReadonlyMap<string, PluginDependencyMode>
	rootEntry: string
	definitions: readonly (PluginSemanticDefinition &
		Readonly<{ moduleId: string; start: number; end: number }>)[]
	owners: readonly InspectedSemanticOwner[]
	files: readonly Readonly<{ id: string; code: string }>[]
}>

/**
 * Reads authoring syntax without invoking bundler hooks, Workbench lowering or project modules.
 * Each call owns fresh semantic state. The caller owns resolver policy and cancellation.
 * Strict compiler diagnostics deliberately propagate: an invalid package is not an empty inventory.
 */
type SourceInspectionOptions = {
	packageJsonPath?: string
	moduleIds?: readonly string[]
	root?: string
	sourceSpaces?: PluginSemanticsPluginOptions['sourceSpaces']
	resolve?(source: string, importer: string): Promise<string | undefined>
	readSource?(file: string): Promise<string>
	signal?: AbortSignal
	maxFiles?: number
	maxSourceBytes?: number
	/** Reuse the bounded read-only AST cache when called inside a build/lint pass. */
	cacheAst?: boolean
}

export function inspectPluginPackage(
	options: SourceInspectionOptions & { packageJsonPath: string },
): Promise<InspectedPluginPackage> {
	return inspectPluginSource(options)
}

/** Internal targeted source inspection, using the same package/source precedence as transforms. */
export async function inspectPluginSource(
	options: SourceInspectionOptions,
): Promise<InspectedPluginPackage> {
	const reads: InspectionReadState = {
		files: new Map(),
		bytes: 0,
		signal: options.signal,
		maxFiles: options.maxFiles ?? 4096,
		maxSourceBytes: options.maxSourceBytes ?? 32 * 1024 * 1024,
		cacheAst: options.cacheAst,
		readSource: options.readSource,
	}
	return inspectionReads.run(reads, async () => {
		const result = await inspectPluginPackageSource({
			...options,
			...(options.packageJsonPath
				? { packageJsonPath: await realpath(options.packageJsonPath) }
				: {}),
			moduleIds: await Promise.all((options.moduleIds ?? []).map((file) => realpath(file))),
		}).catch((cause) => {
			throw reads.failure ?? cause
		})
		if (reads.failure) throw reads.failure
		options.signal?.throwIfAborted()
		const paths = new Map<string, string>()
		const canonical = async (path: string): Promise<string> => {
			let resolved = paths.get(path)
			if (!resolved) {
				resolved = await realpath(path)
				paths.set(path, resolved)
			}
			return resolved
		}
		const definitions = await Promise.all(
			result.definitions.map(async (definition) => ({
				...definition,
				moduleId: await canonical(definition.moduleId),
			})),
		)
		const owners = await Promise.all(
			result.owners.map(async (owner) => {
				const moduleId = await canonical(owner.moduleId)
				const parts = await Promise.all(
					owner.parts.map(async (part) => ({
						...part,
						...(part.target
							? { target: { ...part.target, moduleId: await canonical(part.target.moduleId) } }
							: {}),
					})),
				)
				return { ...owner, moduleId, key: originKey(moduleId, owner.className), parts }
			}),
		)
		return {
			...result,
			rootEntry: await canonical(result.rootEntry),
			definitions,
			owners: [...new Map(owners.map((owner) => [owner.key, owner])).values()],
			files: [...reads.files].map(([id, code]) => ({ id, code })),
		}
	})
}

async function inspectPluginPackageSource(
	options: SourceInspectionOptions,
): Promise<InspectedPluginPackage> {
	const error = (message: string): never => {
		throw new Error(message)
	}
	const check = (): void => {
		options.signal?.throwIfAborted()
	}
	check()
	const plan = options.packageJsonPath
		? await createPackagePlan(options.packageJsonPath, error, 'inspect')
		: undefined
	check()
	if (!plan && !options.moduleIds?.length)
		error('[pluxel:inspection] a package or source module is required')
	const sourceRoot = options.root ?? plan!.packageRoot
	const packageOwnerCache = new Map<string, Promise<string | undefined>>()
	const inferredPackagePlans = new Map<string, Promise<PackagePlan | undefined>>()
	const files = new Map(inspectionReads.getStore()?.files)
	const inventory = new Map<string, DependencyInventoryNode>()
	const owners: InspectedSemanticOwner[] = []
	const definitions: Array<
		PluginSemanticDefinition & { moduleId: string; start: number; end: number }
	> = []
	const pending = plan
		? [...new Set([...plan.addresses.keys()].map((key) => key.split('\0')[0]!))]
		: [...options.moduleIds!]
	const visited = new Set<string>()
	const sourceSpaces = Promise.resolve(await resolveSourceSpaces(sourceRoot, options.sourceSpaces))
	const sourceFileRealpaths = new Map<string, Promise<string>>()
	while (pending.length > 0) {
		check()
		const id = pending.shift()!
		if (visited.has(id)) continue
		visited.add(id)
		const code = files.get(id) ?? (await readFile(id, 'utf8'))
		files.set(id, code)
		check()
		const ast = parseStandaloneWithLang(code, id)
		if (!ast) error(`[pluxel:plugin-package] failed to parse ${id}`)
		const analysis = analyzeModule(ast)
		const needsPluginPlan = analysis.classes.size > 0 || analysis.refs.size > 0
		const activePlan =
			plan ??
			(needsPluginPlan
				? await inferPackagePlan(id, packageOwnerCache, inferredPackagePlans, error)
				: undefined)
		const addresses = !needsPluginPlan
			? EMPTY_ADDRESSES
			: (plan?.addresses ??
				(await sourceAddresses(
					analysis,
					id,
					sourceSpaces,
					sourceFileRealpaths,
					activePlan?.addresses,
				)))
		const lowerOptions: SemanticModuleOptions = {
			analysis,
			code,
			id,
			sourceRoot,
			sourceSpaces,
			sourceFileRealpaths,
			addresses,
			packagePlan: activePlan,
			strictPackagePlan: Boolean(plan),
			error,
			resolve: async (source) => {
				check()
				return options.resolve ? options.resolve(source, id) : resolveLocalFile(source, id)
			},
		}
		const result = await analyzeSemanticModule(lowerOptions)
		check()
		for (const node of result.dependencyInventory) inventory.set(node.key, node)
		for (const definition of result.definitions) {
			const raw = analysis.classes.get(definition.className)!
			definitions.push({
				...definition,
				moduleId: id,
				start: numberPosition(raw.node.start, error, 'class start'),
				end: numberPosition(raw.node.end, error, 'class end'),
			})
		}
		owners.push(...result.owners)
		for (const owner of result.owners) {
			for (const part of owner.parts) {
				if (part.target && !visited.has(part.target.moduleId)) pending.push(part.target.moduleId)
			}
		}
	}
	// The compiler validates local cycles immediately; offline traversal also guards cycles
	// crossing module boundaries, which otherwise cannot be expanded into occurrence paths.
	const byKey = new Map(owners.map((owner) => [owner.key, owner]))
	const complete = new Set<string>()
	const visit = (key: string, active: Set<string>): void => {
		if (active.has(key))
			error(`[pluxel:plugin-part] cyclic Part containment at ${key.replace('\0', '#')}`)
		if (complete.has(key)) return
		active.add(key)
		for (const part of byKey.get(key)?.parts ?? []) {
			if (part.target) visit(originKey(part.target.moduleId, part.target.className), active)
		}
		active.delete(key)
		complete.add(key)
	}
	for (const owner of owners) visit(owner.key, new Set())
	check()
	return {
		packageName: plan?.packageName ?? '',
		packageDependencies: collectReachablePackageDependencies(inventory, plan?.packageName),
		rootEntry: plan?.rootEntry ?? options.moduleIds![0]!,
		definitions,
		owners,
		files: [...files].map(([id, code]) => ({ id, code })),
	}
}

const EMPTY_ADDRESSES: ReadonlyMap<string, PluginDefinitionAddress> = new Map()

type SemanticModuleOptions = {
	analysis: ModuleAnalysis
	code: string
	id: string
	sourceRoot: string
	sourceSpaces: Promise<readonly ResolvedSourceSpace[]>
	sourceFileRealpaths: Map<string, Promise<string>>
	addresses: ReadonlyMap<string, PluginDefinitionAddress>
	packagePlan?: PackagePlan
	strictPackagePlan: boolean
	error(message: string): never
	resolve(source: string): Promise<string | undefined>
}

async function analyzeSemanticModule(options: SemanticModuleOptions) {
	const { analysis, id } = options
	const requiredSources = new Set<string>()
	const refs: { start: number; end: number; definition: PluginDefinitionAddress }[] = []
	const refAddresses = new Map<string, PluginDefinitionAddress>()

	for (const ref of analysis.refs.values()) {
		if (analysis.exportedRefs.has(ref.name)) {
			options.error(`[pluxel:plugin-ref] ${id} ${ref.name} must not be exported`)
		}
		const address = await resolveTypeAddress(ref.targetType, analysis, id, options, true)
		refAddresses.set(ref.name, address)
		const start = numberPosition(ref.call.start, options.error, `${id} ref start`)
		const end = numberPosition(ref.call.end, options.error, `${id} ref end`)
		refs.push({ start, end, definition: address })
	}

	const definitions: PluginSemanticDefinition[] = []
	const dependencyInventory: DependencyInventoryNode[] = []
	const partOwners: PartOwnerFacts[] = []
	const partRequired: PartRequiredFacts[] = []
	const partOptional: PartOptionalFacts[] = []
	const owners: InspectedSemanticOwner[] = []
	for (const raw of analysis.classes.values()) {
		validateCallerViewPrivateBrand(raw, analysis, id, options.error)
		validateCallerViewCallableFields(raw, analysis, id, options.error)
		validateCallerViewDeclaredFields(raw, analysis, id, options.error)
		if (raw.marked && raw.abstract) {
			options.error(`[pluxel:plugin-marker] ${id} abstract class ${raw.name} must not use @Plugin`)
		}
		if (raw.marked && raw.pluginPartSubclass) {
			options.error(
				`[pluxel:plugin-part] ${id} ${raw.name} must not use @Plugin; PluginPart has no graph identity`,
			)
		}
		const occurrences = partOccurrences(raw, analysis, id, options.error)
		const spec = extractPluxelSpec(raw, analysis, occurrences, id, options.error)
		const targets = await resolvePartTargets(occurrences, analysis, id, options)
		const owner = {
			key: originKey(id, raw.name),
			moduleId: id,
			className: raw.name,
			kind: raw.pluginPartSubclass
				? ('part' as const)
				: raw.marked
					? ('plugin' as const)
					: ('abstract' as const),
			start: numberPosition(raw.node.start, options.error, 'class start'),
			end: numberPosition(raw.node.end, options.error, 'class end'),
			requires: [] as readonly PluginDefinitionAddress[],
			optional: [] as readonly PluginDefinitionAddress[],
			attachments: [] as readonly AttachmentSite[],
			parts: occurrences.map((occurrence, index) => {
				const [moduleId, className] = targets[index]?.split('\0') ?? []
				const member = arrayOf((raw.node.body as AstNode).body).find((value) => {
					const node = value as AstNode
					return (
						node.type === 'PropertyDefinition' && propertyName(node.key) === occurrence.fieldName
					)
				}) as AstNode
				const mount = partsUse(member.value)!
				return {
					...occurrence,
					...(moduleId && className ? { target: { moduleId, className } } : {}),
					start: numberPosition(mount.start, options.error, 'Part mount start'),
					end: numberPosition(mount.end, options.error, 'Part mount end'),
				}
			}),
		}
		const declarations =
			raw.marked || raw.pluginPartSubclass || raw.abstract
				? optionalDeclarations(raw, refAddresses, id, options.error)
				: { optional: [], attachments: [] }
		const { optional, attachments } = declarations
		owner.optional = optional
		owner.attachments = attachments
		const targetsByKey = new Map(
			attachments.map(({ definition }) => [definitionKey(definition), definition]),
		)
		const attachmentFacts =
			attachments.length > 0 ? { attachments: [...targetsByKey.values()] } : {}
		if (raw.marked || raw.abstract || raw.pluginPartSubclass) owners.push(owner)
		if (occurrences.length > 0) {
			partOwners.push({ className: raw.name, occurrences })
		}
		if (raw.pluginPartSubclass) {
			validatePluginPartConstructor(raw, id, options.error)
			const requires = await constructorRequirements(raw, analysis, id, options, requiredSources)
			if (requires.length > 0) partRequired.push({ className: raw.name, requires })
			if (optional.length > 0 || attachments.length > 0)
				partOptional.push({ className: raw.name, optional, ...attachmentFacts })
			owner.requires = requires
			dependencyInventory.push({
				key: originKey(id, raw.name),
				kind: 'part',
				requires,
				optional,
				...attachmentFacts,
				parts: targets,
			})
		}
		if (!raw.marked && !raw.abstract) continue
		const address = options.addresses.get(originKey(id, raw.name))
		if (!address) {
			if (options.strictPackagePlan && raw.marked) {
				options.error(
					`[pluxel:plugin-package] ${id} marked Plugin ${raw.name} must have one unique public package named export`,
				)
			}
			continue
		}
		const providesName = raw.marked ? validateMarker(raw, id, analysis, options.error) : undefined
		const requires = raw.marked
			? await constructorRequirements(raw, analysis, id, options, requiredSources)
			: []
		owner.requires = requires
		const provides =
			raw.marked && providesName
				? await markerProvider(raw, providesName, analysis, id, options)
				: undefined
		definitions.push({
			className: raw.name,
			kind: raw.marked ? 'plugin' : 'abstract',
			definition: address,
			requires,
			optional,
			...attachmentFacts,
			...(provides ? { provides } : {}),
			...(spec.forkable ? { forkable: true } : {}),
		})
		if (raw.marked) {
			dependencyInventory.push({
				key: originKey(id, raw.name),
				kind: 'plugin',
				requires,
				optional,
				...attachmentFacts,
				parts: targets,
				forkable: spec.forkable,
			})
		}
	}
	validateLocalPartContainment(partOwners, analysis, id, options.error)

	return {
		definitions,
		dependencyInventory,
		requiredSources,
		refs,
		partOwners,
		partRequired,
		partOptional,
		owners,
	}
}

async function lowerModule(options: SemanticModuleOptions) {
	const {
		definitions,
		dependencyInventory,
		requiredSources,
		refs,
		partOwners,
		partRequired,
		partOptional,
		owners,
	} = await analyzeSemanticModule(options)
	const serviceLowering = await lowerServiceModule({
		code: options.code,
		id: options.id,
		resolve: options.resolve,
		readSource: (path) => readFile(path, 'utf8'),
		canonicalSourceEntry: async (path) =>
			canonicalSourceEntry(path, await options.sourceSpaces, options.sourceFileRealpaths),
		controlContracts: serviceControlContracts,
		error: options.error,
	})
	const replacements: Replacement[] = refs.map(({ start, end, definition }) => ({
		start,
		end,
		text: `__pluxelDefinePluginRef(${JSON.stringify({ abiVersion: PLUGIN_LOWERING_ABI_VERSION, definition })})`,
	}))
	const transformed = new MagicString(options.code)
	for (const owner of owners)
		for (const site of owner.attachments)
			transformed.appendLeft(site.callbackEnd, `, ${site.start}`)
	for (const replacement of serviceLowering.replacements)
		transformed.overwrite(replacement.start, replacement.end, replacement.text)
	for (const replacement of replacements)
		transformed.overwrite(replacement.start, replacement.end, replacement.text)
	if (
		definitions.length > 0 ||
		replacements.length > 0 ||
		partOwners.length > 0 ||
		partRequired.length > 0 ||
		partOptional.length > 0 ||
		serviceLowering.replacements.length > 0
	) {
		const imports = [
			serviceLowering.hasDefinitions
				? '__defineServiceDefinition as __pluxelDefineServiceDefinition'
				: undefined,
			serviceLowering.hasRefs ? '__defineServiceRef as __pluxelDefineServiceRef' : undefined,
			definitions.length > 0 ? '__setPluginDefinition as __pluxelSetPluginDefinition' : undefined,
			replacements.length > 0 ? '__definePluginRef as __pluxelDefinePluginRef' : undefined,
			partOwners.length > 0 ? '__setPluginParts as __pluxelSetPluginParts' : undefined,
			partRequired.length > 0
				? '__setPluginPartRequires as __pluxelSetPluginPartRequires'
				: undefined,
			partOptional.length > 0
				? '__setPluginPartOptional as __pluxelSetPluginPartOptional'
				: undefined,
		].filter((value): value is string => Boolean(value))
		const lines = [
			'// [pluxel-plugin-semantics] Injected facts',
			`import { ${imports.join(', ')} } from ${JSON.stringify('@pluxel/core/toolchain')};`,
		]
		for (const definition of definitions) {
			const declaration = options.analysis.classes.get(definition.className)
			if (!declaration) options.error(`[pluxel:semantics] Missing class ${definition.className}`)
			// Identity is available to subsequent module-level application declarations.
			// Config/Part assembly still settles at module end, preserving forward schema references.
			transformed.appendLeft(
				numberPosition(declaration.node.end, options.error, `${options.id} class end`),
				`\n__pluxelSetPluginDefinition(${definition.className}, ${JSON.stringify({
					abiVersion: PLUGIN_LOWERING_ABI_VERSION,
					kind: definition.kind,
					definition: definition.definition,
					constructorRequires: definition.requires,
					optional: definition.optional,
					...(definition.attachments && { attachments: definition.attachments }),
					...(definition.provides ? { provides: definition.provides } : {}),
					...(definition.forkable ? { forkable: true } : {}),
				})});\n`,
			)
		}
		for (const owner of partOwners) {
			const occurrences = owner.occurrences
				.map((item) => `{ fieldName: ${JSON.stringify(item.fieldName)}, Part: ${item.partName} }`)
				.join(', ')
			lines.push(
				`__pluxelSetPluginParts(${owner.className}, { abiVersion: ${PLUGIN_LOWERING_ABI_VERSION}, occurrences: [${occurrences}] });`,
			)
		}
		for (const part of partRequired) {
			lines.push(
				`__pluxelSetPluginPartRequires(${part.className}, ${JSON.stringify({ abiVersion: PLUGIN_LOWERING_ABI_VERSION, requires: part.requires })});`,
			)
		}
		for (const part of partOptional) {
			lines.push(
				`__pluxelSetPluginPartOptional(${part.className}, ${JSON.stringify({ abiVersion: PLUGIN_LOWERING_ABI_VERSION, optional: part.optional, ...(part.attachments && { attachments: part.attachments }) })});`,
			)
		}
		transformed.append(`\n${lines.join('\n')}\n`)
	}
	return {
		code: transformed.toString(),
		map: transformed.generateMap({ source: options.id, includeContent: true, hires: true }),
		definitions,
		dependencyInventory,
		requiredSources,
		services: serviceLowering.services,
	}
}

function packageDefinitionDependencies(
	inventory: ReadonlyMap<string, DependencyInventoryNode>,
	key: string,
	provides: PluginDefinitionAddress | undefined,
): serviceControlContracts.PluginControlDependencies | undefined {
	const root = inventory.get(key)
	if (!root) return undefined
	const requires = new Map<string, PluginDefinitionAddress>()
	const optional = new Map<string, PluginDefinitionAddress>()
	const attachments = new Map<string, PluginDefinitionAddress>()
	const visited = new Set<string>()
	const active = new Set<string>()
	function visit(owner: string | undefined): boolean {
		if (!owner || active.has(owner)) return false
		if (visited.has(owner)) return true
		const node = inventory.get(owner)
		if (!node) return false
		active.add(owner)
		for (const address of node.requires) requires.set(pluginDefinitionIndexKey(address), address)
		for (const address of node.attachments ?? [])
			attachments.set(pluginDefinitionIndexKey(address), address)
		for (const address of node.optional) optional.set(pluginDefinitionIndexKey(address), address)
		if (!node.parts.every(visit)) return false
		active.delete(owner)
		visited.add(owner)
		return true
	}
	if (!visit(key)) return undefined
	for (const required of requires.keys()) optional.delete(required)
	return {
		// Core visits the owner's constructor first, then Part occurrences depth-first.
		requires: [...requires.values()],
		optional: [...optional.values()],
		...(attachments.size > 0 && { attachments: [...attachments.values()] }),
		...(provides && { provides }),
		...(root.forkable !== undefined && { forkable: root.forkable }),
	}
}

function collectReachablePackageDependencies(
	inventory: ReadonlyMap<string, DependencyInventoryNode>,
	ownerPackage: string | undefined,
): Map<string, PluginDependencyMode> {
	const dependencies = new Map<string, PluginDependencyMode>()
	const visited = new Set<string>()
	const record = (address: PluginDefinitionAddress, mode: PluginDependencyMode) => {
		if (address.entry.kind === 'source-entry') return
		const packageName = address.entry.packageName
		if (packageName === ownerPackage || pluginDeclarationPackages.has(packageName)) return
		if (mode === 'required' || !dependencies.has(packageName)) {
			dependencies.set(packageName, mode)
		}
	}
	const visit = (key: string) => {
		if (visited.has(key)) return
		visited.add(key)
		const node = inventory.get(key)
		if (!node) return
		for (const address of node.optional) record(address, 'optional')
		for (const address of node.attachments ?? []) record(address, 'optional')
		for (const address of node.requires) record(address, 'required')
		for (const part of node.parts) if (part !== undefined) visit(part)
	}
	for (const node of inventory.values()) {
		if (node.kind === 'plugin') visit(node.key)
	}
	return dependencies
}

async function resolvePartTargets(
	occurrences: readonly Readonly<{ fieldName: string; partName: string }>[],
	analysis: ModuleAnalysis,
	id: string,
	options: Parameters<typeof lowerModule>[0],
): Promise<readonly (string | undefined)[]> {
	const targets: (string | undefined)[] = []
	const modules = new Map<string, Promise<ModuleAnalysis>>()
	const readModule = (moduleId: string): Promise<ModuleAnalysis> => {
		const moduleKey = resolve(stripQuery(moduleId))
		let pending = modules.get(moduleKey)
		if (!pending) {
			pending = readFile(moduleKey, 'utf8').then((source) => {
				const ast = parseStandaloneWithLang(source, moduleKey)
				if (!ast) {
					options.error(`[pluxel:plugin-part] ${id} could not inspect ${moduleKey}`)
				}
				return analyzeModule(ast)
			})
			modules.set(moduleKey, pending)
		}
		return pending
	}
	for (const occurrence of occurrences) {
		if (analysis.classes.has(occurrence.partName)) {
			targets.push(originKey(id, occurrence.partName))
			continue
		}
		const binding = analysis.imports.get(occurrence.partName)
		if (!binding || isBareSpecifier(binding.source)) {
			targets.push(undefined)
			continue
		}
		const resolved = await options.resolve(binding.source)
		if (!resolved) {
			options.error(
				`[pluxel:plugin-part] ${id} could not resolve local Part import ${binding.source}`,
			)
		}
		const clean = resolve(stripQuery(resolved))
		const origin = await resolveExportOrigin(
			clean,
			binding.imported,
			readModule,
			new Set(),
			options.error,
		)
		if (!origin?.raw.pluginPartSubclass) {
			options.error(
				`[pluxel:plugin-part] ${id} ${occurrence.partName} must resolve to one direct PluginPart subclass`,
			)
		}
		targets.push(originKey(origin.id, origin.className))
	}
	return Object.freeze(targets)
}

function analyzeModule(ast: Program): ModuleAnalysis {
	const imports = collectImports(ast)
	const classes = new Map<string, RawClass>()
	const exports = new Map<string, LocalExport>()
	const exportAll: string[] = []
	const refs = new Map<string, RawRef>()
	const exportedRefs = new Set<string>()

	const registerClass = (node: AstNode) => {
		const name = readIdentifier(node.id)
		if (!name) return
		const marker = findPluginMarker(node, imports)
		classes.set(name, {
			node,
			name,
			marked: Boolean(marker),
			abstract: node.abstract === true,
			basePluginSubclass: Boolean(
				frameworkBinding(node.superClass as AstNode, 'BasePlugin', imports),
			),
			pluginPartSubclass: Boolean(
				frameworkBinding(node.superClass as AstNode, 'PluginPart', imports),
			),
			...(marker ? { marker } : {}),
		})
	}

	for (const statement of ast.body ?? []) {
		const node = statement as unknown as AstNode
		if (node.type === 'ClassDeclaration') registerClass(node)
		if (node.type === 'VariableDeclaration') {
			collectPluginRefs(node, imports, refs, false)
		}
		if (node.type === 'ExportAllDeclaration') {
			const source = readLiteralString(node.source)
			// A namespace re-export exposes a namespace value, not its classes as named exports.
			if (source && node.exported == null && node.exportKind !== 'type') exportAll.push(source)
			continue
		}
		if (node.type !== 'ExportNamedDeclaration' && node.type !== 'ExportDefaultDeclaration') {
			continue
		}
		if (node.type === 'ExportDefaultDeclaration') {
			const declaration = node.declaration as AstNode | undefined
			if (declaration?.type === 'ClassDeclaration') registerClass(declaration)
			continue
		}
		if (node.exportKind === 'type') continue
		const declaration = node.declaration as AstNode | undefined
		if (declaration?.type === 'ClassDeclaration') {
			registerClass(declaration)
			const name = readIdentifier(declaration.id)
			if (name) exports.set(name, { kind: 'local', local: name })
		}
		if (declaration?.type === 'VariableDeclaration') {
			collectPluginRefs(declaration, imports, refs, true)
			for (const rawDeclaration of arrayOf(declaration.declarations)) {
				const name = readIdentifier((rawDeclaration as AstNode).id)
				if (name) exportedRefs.add(name)
			}
		}
		const source = readLiteralString(node.source)
		for (const rawSpecifier of arrayOf(node.specifiers)) {
			const specifier = rawSpecifier as AstNode
			if (specifier.exportKind === 'type') continue
			const exported = propertyName(specifier.exported)
			const local = propertyName(specifier.local)
			if (!exported || !local) continue
			if (source) exports.set(exported, { kind: 'reexport', source, imported: local })
			else {
				exports.set(exported, { kind: 'local', local })
				if (refs.has(local)) exportedRefs.add(local)
			}
		}
	}
	for (const raw of classes.values()) {
		if (raw.abstract && !raw.basePluginSubclass && !raw.pluginPartSubclass && !raw.marked) {
			classes.delete(raw.name)
		}
	}
	const declaredRefCalls = new Set([...refs.values()].map((ref) => ref.call.start))
	walkAst(ast, (node) => {
		if (
			node.type !== 'CallExpression' ||
			!frameworkBinding(node.callee as AstNode, 'definePluginRef', imports)
		)
			return
		if (!declaredRefCalls.has(node.start)) {
			throw new Error(
				'[pluxel:plugin-ref] definePluginRef<T>() must be assigned to a non-exported module-level const',
			)
		}
	})

	return { ast, imports, classes, exports, exportAll, refs, exportedRefs }
}

function collectImports(ast: Program): Map<string, ImportBinding> {
	const imports = new Map<string, ImportBinding>()
	for (const statement of ast.body ?? []) {
		const node = statement as unknown as AstNode
		if (node.type !== 'ImportDeclaration') continue
		const source = readLiteralString(node.source)
		if (!source) continue
		for (const raw of arrayOf(node.specifiers)) {
			const specifier = raw as AstNode
			const local = readIdentifier(specifier.local)
			if (!local) continue
			const namespace = specifier.type === 'ImportNamespaceSpecifier'
			const imported =
				specifier.type === 'ImportDefaultSpecifier'
					? 'default'
					: (readIdentifier(specifier.imported) ?? local)
			imports.set(local, {
				source,
				imported,
				local,
				namespace,
				typeOnly: node.importKind === 'type' || specifier.importKind === 'type',
			})
		}
	}
	return imports
}

function collectPluginRefs(
	declaration: AstNode,
	imports: Map<string, ImportBinding>,
	refs: Map<string, RawRef>,
	_exported: boolean,
): void {
	if (declaration.kind !== 'const') return
	for (const rawDeclaration of arrayOf(declaration.declarations)) {
		const item = rawDeclaration as AstNode
		const name = readIdentifier(item.id)
		const call = item.init as AstNode | undefined
		if (
			!name ||
			call?.type !== 'CallExpression' ||
			!frameworkBinding(call.callee as AstNode, 'definePluginRef', imports)
		) {
			continue
		}
		const args = arrayOf(call.arguments)
		const typeArguments = (call.typeArguments as AstNode | undefined)?.params
		const params = arrayOf(typeArguments)
		const targetType = params.length === 1 ? simpleTypeReference(params[0]) : undefined
		if (args.length > 0) {
			throw new Error(
				`[pluxel:plugin-ref] ${name} expects definePluginRef<RootPluginType>() with no runtime arguments`,
			)
		}
		if (!targetType) {
			throw new Error(
				`[pluxel:plugin-ref] ${name} expects one simple Plugin type (a local class or a direct type-only named import), for example definePluginRef<AuditPlugin>()`,
			)
		}
		refs.set(name, { name, call, targetType })
	}
}

async function sourceAddresses(
	analysis: ModuleAnalysis,
	id: string,
	spacesPromise: Promise<readonly ResolvedSourceSpace[]>,
	fileRealpaths: Map<string, Promise<string>>,
	packageAddresses: ReadonlyMap<string, PluginDefinitionAddress> | undefined,
): Promise<Map<string, PluginDefinitionAddress>> {
	const byLocal = new Map<string, string[]>()
	for (const [exportName, target] of analysis.exports) {
		if (target.kind !== 'local') continue
		const binding = analysis.imports.get(target.local)
		if (binding) continue
		const list = byLocal.get(target.local) ?? []
		list.push(exportName)
		byLocal.set(target.local, list)
	}
	const addresses = new Map<string, PluginDefinitionAddress>()
	let sourceEntry: PluginEntryAddress | undefined
	for (const raw of analysis.classes.values()) {
		if (!raw.marked && !raw.abstract) continue
		const origin = originKey(id, raw.name)
		const packageAddress = packageAddresses?.get(origin)
		if (packageAddress) {
			addresses.set(origin, packageAddress)
			continue
		}
		const names = byLocal.get(raw.name) ?? []
		if (names.length > 1) {
			throw new Error(
				`[pluxel:semantics] ${id} ${raw.name} is exported by multiple root names: ${names.join(', ')}`,
			)
		}
		const exportName = names[0] ?? raw.name
		sourceEntry ??= await canonicalSourceEntry(id, await spacesPromise, fileRealpaths)
		addresses.set(origin, { entry: sourceEntry, exportName })
	}
	return addresses
}

function lexicalSourceAddresses(
	analysis: ModuleAnalysis,
	id: string,
	root: string,
): Map<string, PluginDefinitionAddress> {
	const byLocal = new Map<string, string[]>()
	for (const [exportName, target] of analysis.exports) {
		if (target.kind !== 'local' || analysis.imports.has(target.local)) continue
		const list = byLocal.get(target.local) ?? []
		list.push(exportName)
		byLocal.set(target.local, list)
	}
	const path = lexicalSourcePath(root, id)
	const addresses = new Map<string, PluginDefinitionAddress>()
	for (const raw of analysis.classes.values()) {
		if (!raw.marked && !raw.abstract) continue
		const names = byLocal.get(raw.name) ?? []
		if (names.length > 1) {
			throw new Error(
				`[pluxel:semantics] ${id} ${raw.name} is exported by multiple root names: ${names.join(', ')}`,
			)
		}
		addresses.set(originKey(id, raw.name), {
			entry: { kind: 'source-entry', sourceSpace: 'app', path },
			exportName: names[0] ?? raw.name,
		})
	}
	return addresses
}

async function constructorRequirements(
	raw: RawClass,
	analysis: ModuleAnalysis,
	id: string,
	options: Parameters<typeof lowerModule>[0],
	requiredSources: Set<string>,
): Promise<PluginDefinitionAddress[]> {
	const members = arrayOf((raw.node.body as AstNode | undefined)?.body)
	const constructor = members.find(
		(value) =>
			(value as AstNode).type === 'MethodDefinition' && (value as AstNode).kind === 'constructor',
	) as AstNode | undefined
	if (!constructor) return []
	const params = arrayOf((constructor.value as AstNode | undefined)?.params)
	const out: PluginDefinitionAddress[] = []
	const seen = new Map<string, Readonly<{ index: number; typeName: string }>>()
	for (const parameter of params) {
		const typeName = parameterTypeName(parameter)
		if (!typeName) {
			options.error(
				`[pluxel:plugin-di] ${id} ${raw.name} constructor parameters must be simple Plugin type references`,
			)
		}
		const binding = analysis.imports.get(typeName)
		if (binding?.typeOnly) {
			options.error(
				`[pluxel:plugin-di] ${id} ${raw.name} required dependency ${typeName} must use a value import`,
			)
		}
		const address = await resolveTypeAddress(typeName, analysis, id, options, false)
		const key = pluginDefinitionIndexKey(address)
		const previous = seen.get(key)
		if (previous) {
			options.error(
				`[pluxel:plugin-di] plugin_dependency_requirement_duplicate: ${id} ${raw.name} constructor parameters ${previous.index} (${previous.typeName}) and ${out.length} (${typeName}) resolve to the same Plugin definition; repeated requirements need an explicit stable role and are not supported`,
			)
		}
		seen.set(key, { index: out.length, typeName })
		out.push(address)
		if (binding && isBareSpecifier(binding.source)) {
			requiredSources.add(binding.source)
		}
	}
	return out
}

const INIT_RUNTIME_MEMBERS = new Set(['signal', 'onConfigUpdate', 'configControl'])
const TS_RUNTIME_EXPRESSION_TYPES = new Set([
	'TSAsExpression',
	'TSSatisfiesExpression',
	'TSTypeAssertion',
	'TSNonNullExpression',
	'TSInstantiationExpression',
	'TSParameterProperty',
	'TSEnumDeclaration',
])
const SKIPPED_AST_KEYS = new Set([
	'parent',
	'typeAnnotation',
	'typeParameters',
	'typeArguments',
	'returnType',
	'superTypeArguments',
	'implements',
	'decorators',
])

function unwrapParentheses(value: unknown): AstNode | undefined {
	let current = value as AstNode | undefined
	while (current?.type === 'ParenthesizedExpression') {
		current = current.expression as AstNode | undefined
	}
	return current
}

function directLexicalBlockBindings(statements: readonly unknown[]): Set<string> {
	const names = new Set<string>()
	for (const raw of statements) {
		const stmt = raw as AstNode | undefined
		if (!stmt) continue
		if (stmt.type === 'VariableDeclaration' && stmt.kind !== 'var') {
			for (const decl of arrayOf(stmt.declarations)) {
				bindingNames((decl as AstNode).id as AstNode, names)
			}
		} else if (stmt.type === 'FunctionDeclaration' || stmt.type === 'ClassDeclaration') {
			bindingNames(stmt.id as AstNode, names)
		}
	}
	return names
}

function isSuperInitCallWithArg(call: AstNode, argIdent: AstNode): boolean {
	if (call.type !== 'CallExpression') return false
	const callee = unwrapParentheses(call.callee)
	if (
		callee?.type !== 'MemberExpression' ||
		(callee.object as AstNode | undefined)?.type !== 'Super'
	)
		return false
	const method = callee.computed
		? readLiteralString(callee.property)
		: readIdentifier(callee.property)
	if (method !== 'init') return false
	const args = arrayOf(call.arguments)
	if (args.length !== 1) return false
	const first = args[0] as AstNode
	if (first.type === 'SpreadElement') return false
	return unwrapParentheses(first) === argIdent
}

function optionalDeclarations(
	raw: RawClass,
	refs: ReadonlyMap<string, PluginDefinitionAddress>,
	id: string,
	error: (message: string) => never,
): { optional: PluginDefinitionAddress[]; attachments: AttachmentSite[] } {
	const optional = new Map<string, PluginDefinitionAddress>()
	const attachments: AttachmentSite[] = []
	const acceptedMembers = new Set<AstNode>()
	const member = arrayOf((raw.node.body as AstNode).body).find((item) => {
		const method = item as AstNode
		return (
			method.type === 'MethodDefinition' &&
			!method.static &&
			method.kind === 'method' &&
			propertyName(method.key) === 'init'
		)
	}) as AstNode | undefined
	const fn = member?.value as AstNode | undefined
	const body = fn?.body as AstNode | undefined
	if (!fn || !body) return { optional: [], attachments: [] }

	const params = arrayOf(fn.params) as AstNode[]
	const firstParamIndex =
		params[0]?.type === 'Identifier' && readIdentifier(params[0]) === 'this' ? 1 : 0
	const firstParam = params[firstParamIndex]
	if (!firstParam) return { optional: [], attachments: [] }
	if (firstParam.type !== 'Identifier') {
		error(
			`[pluxel:plugin-init] ${id} ${raw.name} init() first parameter must be a simple identifier`,
		)
	}
	const paramName = readIdentifier(firstParam)!

	const matchParamCall = (
		call: AstNode,
	): Readonly<{ method: 'optional' | 'attachTo'; member: AstNode }> | undefined => {
		if (call.type !== 'CallExpression' || call.optional === true) return undefined
		const callee = unwrapParentheses(call.callee)
		if (callee?.type !== 'MemberExpression' || callee.optional === true) return undefined
		const obj = callee.object as AstNode | undefined
		if (obj?.type !== 'Identifier' || readIdentifier(obj) !== paramName) return undefined
		const name = callee.computed
			? readLiteralString(callee.property)
			: readIdentifier(callee.property)
		if (name !== 'optional' && name !== 'attachTo') return undefined
		return { method: name, member: callee }
	}

	for (const item of arrayOf(body.body)) {
		const statement = item as AstNode
		const variable = statement.type === 'VariableDeclaration' && statement.kind === 'const'
		const values = variable
			? arrayOf(statement.declarations).map((declarator) => (declarator as AstNode).init)
			: statement.type === 'ExpressionStatement'
				? [statement.expression]
				: []
		for (const rawValue of values) {
			const call = unwrapParentheses(rawValue)
			if (!call) continue
			const matched = matchParamCall(call)
			if (!matched) continue
			const { method, member: calleeMember } = matched
			if (method === 'attachTo' && variable) continue
			if (raw.abstract) {
				error(
					`[pluxel:plugin-init] ${id} abstract class ${raw.name} must not call ${paramName}.${method}()`,
				)
			}
			const args = arrayOf(call.arguments) as AstNode[]
			const ref = readIdentifier(args[0])
			const definition = ref && refs.get(ref)
			if (!definition || args.length !== (method === 'optional' ? 1 : 2)) {
				error(
					`[pluxel:plugin-ref] ${id} ${raw.name} ${paramName}.${method}() requires a module-level PluginRef${method === 'attachTo' ? ' and one callback' : ''}`,
				)
			}
			acceptedMembers.add(calleeMember)
			if (method === 'optional') {
				optional.set(definitionKey(definition), definition)
				continue
			}
			const argument = args[1]!
			const setup = unwrapParentheses(argument)
			if (
				!setup ||
				(setup.type !== 'ArrowFunctionExpression' && setup.type !== 'FunctionExpression') ||
				setup.async ||
				setup.generator
			) {
				error(
					`[pluxel:plugin-ref] ${id} ${raw.name} ${paramName}.attachTo() callback must be synchronous`,
				)
			}
			attachments.push({
				definition,
				start: numberPosition(call.start, error, 'attachTo start'),
				end: numberPosition(call.end, error, 'attachTo end'),
				callbackEnd: numberPosition(argument.end, error, 'attachTo callback end'),
			})
		}
	}

	const checkParamReference = (ident: AstNode, parent: AstNode | undefined): void => {
		if (parent && isSuperInitCallWithArg(parent, ident)) return
		if (parent?.type === 'MemberExpression' && parent.object === ident) {
			const prop = parent.computed
				? readLiteralString(parent.property)
				: readIdentifier(parent.property)
			if (prop && INIT_RUNTIME_MEMBERS.has(prop)) return
			if (prop === 'optional' || prop === 'attachTo') {
				if (acceptedMembers.has(parent) && parent.optional !== true) return
				if (raw.abstract) {
					error(
						`[pluxel:plugin-init] ${id} abstract class ${raw.name} must not call ${paramName}.${prop}()`,
					)
				}
				error(
					`[pluxel:plugin-ref] ${id} ${raw.name} ${paramName}.${prop}() must be a direct top-level statement in init()${prop === 'optional' ? ' or a direct const initializer' : ''}`,
				)
			}
			error(
				`[pluxel:plugin-init] ${id} ${raw.name} unsupported property access on init parameter ${paramName}`,
			)
		}
		error(
			`[pluxel:plugin-init] ${id} ${raw.name} init parameter ${paramName} must not be aliased, destructured, or passed to helpers`,
		)
	}

	const visitNode = (
		node: AstNode | undefined | null,
		parent: AstNode | undefined,
		inNestedFunction: boolean,
	): void => {
		if (!node || typeof node.type !== 'string') return
		if (node.type.startsWith('TS') && !TS_RUNTIME_EXPRESSION_TYPES.has(node.type)) return

		if (node.type === 'Identifier') {
			if (readIdentifier(node) === paramName) {
				checkParamReference(node, parent)
			}
			return
		}

		if (node.type === 'BlockStatement' && node !== body) {
			if (directLexicalBlockBindings(arrayOf(node.body)).has(paramName)) return
		} else if (node.type === 'StaticBlock') {
			if (directLexicalBlockBindings(arrayOf(node.body)).has(paramName)) return
		} else if (node.type === 'SwitchStatement') {
			visitNode(node.discriminant as AstNode, node, inNestedFunction)
			const caseStatements = arrayOf(node.cases).flatMap((item) =>
				arrayOf((item as AstNode).consequent),
			)
			if (directLexicalBlockBindings(caseStatements).has(paramName)) return
			for (const switchCase of arrayOf(node.cases)) {
				visitNode(switchCase as AstNode, node, inNestedFunction)
			}
			return
		} else if (node.type === 'CatchClause') {
			if (bindingNames(node.param as AstNode).has(paramName)) return
			visitNode(node.body as AstNode, node, inNestedFunction)
			return
		} else if (
			node.type === 'ForStatement' ||
			node.type === 'ForInStatement' ||
			node.type === 'ForOfStatement'
		) {
			const header = (node.init ?? node.left) as AstNode | undefined
			if (header?.type === 'VariableDeclaration' && header.kind !== 'var') {
				const names = new Set<string>()
				for (const decl of arrayOf(header.declarations)) {
					bindingNames((decl as AstNode).id as AstNode, names)
				}
				if (names.has(paramName)) return
			}
		} else if (
			node.type === 'FunctionDeclaration' ||
			node.type === 'FunctionExpression' ||
			node.type === 'ArrowFunctionExpression'
		) {
			if (factoryBindings(node).has(paramName)) return
			for (const param of arrayOf(node.params)) {
				visitBindingDefaults(param as AstNode, true)
			}
			visitNode(node.body as AstNode, node, true)
			return
		} else if (node.type === 'ClassDeclaration' || node.type === 'ClassExpression') {
			visitNode(node.superClass as AstNode | undefined, node, inNestedFunction)
			if (readIdentifier(node.id) === paramName) return
			visitNode(node.body as AstNode | undefined, node, inNestedFunction)
			return
		} else if (node.type === 'VariableDeclaration') {
			if (!inNestedFunction && node.kind === 'var') {
				for (const rawDecl of arrayOf(node.declarations)) {
					const decl = rawDecl as AstNode
					if (bindingNames(decl.id as AstNode).has(paramName)) {
						error(
							`[pluxel:plugin-init] ${id} ${raw.name} init parameter ${paramName} must not be redeclared`,
						)
					}
				}
			}
			for (const rawDecl of arrayOf(node.declarations)) {
				const decl = rawDecl as AstNode
				visitBindingDefaults(decl.id as AstNode, inNestedFunction)
				visitNode(decl.init as AstNode | undefined, decl, inNestedFunction)
			}
			return
		} else if (node.type === 'MemberExpression') {
			visitNode(node.object as AstNode, node, inNestedFunction)
			if (node.computed) visitNode(node.property as AstNode, node, inNestedFunction)
			return
		} else if (node.type === 'Property') {
			if (node.computed) visitNode(node.key as AstNode, node, inNestedFunction)
			visitNode(node.value as AstNode, node, inNestedFunction)
			return
		} else if (node.type === 'PropertyDefinition' || node.type === 'MethodDefinition') {
			if (node.computed) visitNode(node.key as AstNode, node, inNestedFunction)
			visitNode(node.value as AstNode | undefined, node, inNestedFunction)
			return
		} else if (node.type === 'LabeledStatement') {
			visitNode(node.body as AstNode, node, inNestedFunction)
			return
		} else if (node.type === 'BreakStatement' || node.type === 'ContinueStatement') {
			return
		} else if (node.type === 'ParenthesizedExpression') {
			visitNode(node.expression as AstNode, parent, inNestedFunction)
			return
		}

		for (const [key, value] of Object.entries(node)) {
			if (SKIPPED_AST_KEYS.has(key)) continue
			if (Array.isArray(value)) {
				for (const item of value) {
					if (item && typeof item === 'object' && 'type' in item) {
						visitNode(item as AstNode, node, inNestedFunction)
					}
				}
			} else if (value && typeof value === 'object' && 'type' in value) {
				visitNode(value as AstNode, node, inNestedFunction)
			}
		}
	}

	const visitBindingDefaults = (pattern: AstNode | undefined, inNestedFunction: boolean): void => {
		if (!pattern || typeof pattern.type !== 'string') return
		if (pattern.type === 'AssignmentPattern') {
			visitBindingDefaults(pattern.left as AstNode | undefined, inNestedFunction)
			visitNode(pattern.right as AstNode | undefined, pattern, inNestedFunction)
		} else if (pattern.type === 'ArrayPattern') {
			for (const element of arrayOf(pattern.elements)) {
				visitBindingDefaults(element as AstNode | undefined, inNestedFunction)
			}
		} else if (pattern.type === 'ObjectPattern') {
			for (const rawProp of arrayOf(pattern.properties)) {
				const prop = rawProp as AstNode
				if (prop.type === 'RestElement') {
					visitBindingDefaults(prop.argument as AstNode | undefined, inNestedFunction)
				} else {
					if (prop.computed) visitNode(prop.key as AstNode | undefined, prop, inNestedFunction)
					visitBindingDefaults(prop.value as AstNode | undefined, inNestedFunction)
				}
			}
		} else if (pattern.type === 'RestElement') {
			visitBindingDefaults(pattern.argument as AstNode | undefined, inNestedFunction)
		} else if (pattern.type === 'TSParameterProperty') {
			visitBindingDefaults(pattern.parameter as AstNode | undefined, inNestedFunction)
		}
	}

	visitNode(body, fn, false)
	return { optional: [...optional.values()], attachments }
}

function extractPluxelSpec(
	raw: RawClass,
	analysis: ModuleAnalysis,
	occurrences: readonly Readonly<{ fieldName: string; partName: string }>[],
	id: string,
	error: (message: string) => never,
): Readonly<{ forkable: boolean }> {
	const specMembers = findPluxelSpecMembers(raw.node as unknown as EstreeNode, analysis.imports)
	const bodyMembers = arrayOf((raw.node.body as AstNode | undefined)?.body) as AstNode[]
	const hasOwnConfigUse = bodyMembers.some(
		(member) =>
			member.type === 'PropertyDefinition' && Boolean(dollarUseCall(member.value, 'config')),
	)
	if (specMembers.length > 0) {
		if (raw.abstract) {
			error(
				`[pluxel:plugin-spec] ${id} abstract class ${raw.name} must not declare static readonly [PLUXEL_SPEC]`,
			)
		}
		if (!raw.marked && !raw.pluginPartSubclass) {
			error(
				`[pluxel:plugin-spec] ${id} ${raw.name} [PLUXEL_SPEC] is only valid on a concrete @Plugin or PluginPart`,
			)
		}
		if (specMembers.length > 1) {
			error(`[pluxel:plugin-spec] ${id} ${raw.name} must declare [PLUXEL_SPEC] at most once`)
		}
		const member = specMembers[0]!
		const memberValue = getNodeField(member, 'value')
		if (!member.static || !member.readonly || member.declare || member.optional || !memberValue) {
			error(
				`[pluxel:plugin-spec] ${id} ${raw.name} must declare static readonly [PLUXEL_SPEC] = { ... }`,
			)
		}
		const inspected = inspectPluxelSpecInitializer(memberValue)
		if (inspected.hasNonConstAs) {
			error(`[pluxel:plugin-spec] ${id} ${raw.name} [PLUXEL_SPEC] must not use non-const "as" cast`)
		}
		if (inspected.expression.type !== 'ObjectExpression') {
			error(`[pluxel:plugin-spec] ${id} ${raw.name} [PLUXEL_SPEC] must be a plain object literal`)
		}
		const allowedKeys = raw.pluginPartSubclass
			? new Set(['config', 'parts'])
			: new Set(['forkable', 'config', 'parts'])
		const seen = new Set<string>()
		let forkable = false
		let hasSpecConfig = false
		let specParts: EstreeNode | undefined
		for (const prop of getNodeArrayField(inspected.expression, 'properties')) {
			if (
				prop.type !== 'Property' ||
				prop.computed === true ||
				prop.kind !== 'init' ||
				prop.method === true
			) {
				error(`[pluxel:plugin-spec] ${id} ${raw.name} [PLUXEL_SPEC] must use plain static fields`)
			}
			const key = getStaticPropertyName(prop.key, false)
			if (!key) {
				error(`[pluxel:plugin-spec] ${id} ${raw.name} [PLUXEL_SPEC] must use static keys`)
			}
			if (seen.has(key)) {
				error(
					`[pluxel:plugin-spec] ${id} ${raw.name} [PLUXEL_SPEC] has duplicate field ${JSON.stringify(key)}`,
				)
			}
			seen.add(key)
			if (!allowedKeys.has(key)) {
				if (key === 'forkable' && raw.pluginPartSubclass) {
					error(`[pluxel:plugin-spec] ${id} ${raw.name} PluginPart must not declare forkable`)
				}
				error(
					`[pluxel:plugin-spec] ${id} ${raw.name} unsupported [PLUXEL_SPEC] field ${JSON.stringify(key)}`,
				)
			}
			const value = getNodeField(prop, 'value')
			if (!value) continue
			if (key === 'forkable') {
				if (!isLiteralTrue(value)) {
					error(
						`[pluxel:plugin-spec] ${id} ${raw.name} [PLUXEL_SPEC].forkable must be the boolean literal true`,
					)
				}
				forkable = true
			} else if (key === 'config') {
				hasSpecConfig = true
			} else if (key === 'parts') {
				specParts = value
			}
		}
		if (hasSpecConfig && !hasOwnConfigUse) {
			error(
				`[pluxel:plugin-spec] ${id} ${raw.name} [PLUXEL_SPEC].config is declared without this.$use.config()`,
			)
		}
		if (!hasSpecConfig && hasOwnConfigUse) {
			error(
				`[pluxel:plugin-spec] ${id} ${raw.name} declares this.$use.config() and must include config in [PLUXEL_SPEC]`,
			)
		}
		if (specParts) {
			const inspectedParts = inspectPluxelSpecInitializer(specParts)
			if (inspectedParts.hasNonConstAs || inspectedParts.expression.type !== 'ObjectExpression') {
				error(
					`[pluxel:plugin-spec] ${id} ${raw.name} [PLUXEL_SPEC].parts must be a plain object literal`,
				)
			}
			const partProps = getNodeArrayField(inspectedParts.expression, 'properties')
			if (partProps.length === 0) {
				error(`[pluxel:plugin-spec] ${id} ${raw.name} [PLUXEL_SPEC].parts must not be empty`)
			}
			const occurrenceByField = new Map(occurrences.map((item) => [item.fieldName, item.partName]))
			const seenParts = new Set<string>()
			for (const prop of partProps) {
				if (
					prop.type !== 'Property' ||
					prop.computed === true ||
					prop.kind !== 'init' ||
					prop.method === true
				) {
					error(
						`[pluxel:plugin-spec] ${id} ${raw.name} [PLUXEL_SPEC].parts must use plain static fields`,
					)
				}
				const field = getStaticPropertyName(prop.key, false)
				const value = getNodeField(prop, 'value')
				const expectedPart = field ? occurrenceByField.get(field) : undefined
				if (!field || !value || !expectedPart) {
					error(
						`[pluxel:plugin-spec] ${id} ${raw.name} [PLUXEL_SPEC].parts.${field ?? '<unknown>'} does not match a this.$use.part() field`,
					)
				}
				if (seenParts.has(field)) {
					error(
						`[pluxel:plugin-spec] ${id} ${raw.name} [PLUXEL_SPEC].parts has duplicate field ${JSON.stringify(field)}`,
					)
				}
				seenParts.add(field)
				const actualPart = readIdentifier(unwrapExpression(value))
				if (!actualPart) {
					error(
						`[pluxel:plugin-spec] ${id} ${raw.name} [PLUXEL_SPEC].parts.${field} must be a PluginPart class identifier`,
					)
				}
			}
		}
		return { forkable }
	}
	if ((raw.marked || raw.pluginPartSubclass) && hasOwnConfigUse) {
		error(
			`[pluxel:plugin-spec] ${id} ${raw.name} declares this.$use.config() and must declare static readonly [PLUXEL_SPEC]`,
		)
	}
	return { forkable: false }
}

async function markerProvider(
	raw: RawClass,
	providesName: string,
	analysis: ModuleAnalysis,
	id: string,
	options: Parameters<typeof lowerModule>[0],
): Promise<PluginDefinitionAddress> {
	if (!analysis.imports.has(providesName) && !analysis.classes.get(providesName)?.abstract) {
		options.error(
			`[pluxel:plugin-marker] ${id} ${raw.name} @Plugin({ provides }) target ${providesName} must be an abstract Plugin token`,
		)
	}
	return resolveTypeAddress(providesName, analysis, id, options, false)
}

function validateMarker(
	raw: RawClass,
	id: string,
	_analysis: ModuleAnalysis,
	error: (message: string) => never,
): string | undefined {
	const expression = raw.marker?.expression as AstNode | undefined
	if (!expression || expression.type !== 'CallExpression') return undefined
	const args = arrayOf(expression.arguments)
	if (args.length === 0) return undefined
	if (args.length > 1) {
		error(
			`[pluxel:plugin-marker] ${id} ${raw.name} @Plugin() accepts at most one options object argument`,
		)
	}
	const optionsNode = args[0] as AstNode
	if (optionsNode.type !== 'ObjectExpression') {
		error(
			`[pluxel:plugin-marker] ${id} ${raw.name} @Plugin() options must be a plain object literal (use @Plugin({ provides: Token }) instead of positional arguments)`,
		)
	}
	const seen = new Set<string>()
	let providesName: string | undefined
	for (const rawProperty of arrayOf(optionsNode.properties)) {
		const property = rawProperty as AstNode
		if (
			property.type !== 'Property' ||
			property.computed === true ||
			property.kind !== 'init' ||
			property.method === true
		) {
			error(`[pluxel:plugin-marker] ${id} ${raw.name} @Plugin() options must use literal fields`)
		}
		const key = propertyName(property.key)
		if (!key || seen.has(key)) {
			error(
				`[pluxel:plugin-marker] ${id} ${raw.name} duplicate or invalid @Plugin option ${JSON.stringify(key)}`,
			)
		}
		seen.add(key)
		if (key === 'provides') {
			const value = property.value as AstNode | undefined
			if (value?.type !== 'Identifier') {
				error(
					`[pluxel:plugin-marker] ${id} ${raw.name} @Plugin({ provides }) must be a Plugin token identifier`,
				)
			}
			const name = readIdentifier(value)
			if (!name || name === 'undefined') {
				error(
					`[pluxel:plugin-marker] ${id} ${raw.name} @Plugin({ provides }) must not be undefined`,
				)
			}
			providesName = name
			continue
		}
		if (key === 'displayName') {
			const value = readLiteralString(property.value)
			if (!value?.trim()) {
				error(
					`[pluxel:plugin-marker] ${id} ${raw.name} displayName must be a non-empty string literal`,
				)
			}
			continue
		}
		if (key === 'startTimeoutMs') {
			const value = literalNumber(property.value)
			if (!isStartTimeoutMs(value)) {
				error(
					`[pluxel:plugin-marker] ${id} ${raw.name} startTimeoutMs must be an integer literal from 1 to 2147483647`,
				)
			}
			continue
		}
		if (key === 'forkable') {
			error(
				`[pluxel:plugin-marker] ${id} ${raw.name} forkable moved from @Plugin() to static readonly [PLUXEL_SPEC] = { forkable: true } as const`,
			)
		}
		error(
			`[pluxel:plugin-marker] ${id} ${raw.name} unsupported @Plugin option ${JSON.stringify(key)}`,
		)
	}
	return providesName
}

async function resolveTypeAddress(
	typeName: string,
	analysis: ModuleAnalysis,
	id: string,
	options: Parameters<typeof lowerModule>[0],
	typeOnly: boolean,
): Promise<PluginDefinitionAddress> {
	const binding = analysis.imports.get(typeName)
	if (!binding) {
		const own = options.addresses.get(originKey(id, typeName))
		if (own) return own
		options.error(`[pluxel:plugin-provenance] ${id} cannot prove Plugin type ${typeName}`)
	}
	if (binding.namespace) {
		options.error(`[pluxel:plugin-provenance] ${id} namespace Plugin references are not supported`)
	}
	if (typeOnly && !binding.typeOnly) {
		options.error(
			`[pluxel:plugin-ref] ${id} PluginRef target ${typeName} must use a direct type-only import`,
		)
	}
	if (!typeOnly && binding.typeOnly) {
		options.error(
			`[pluxel:plugin-di] ${id} required Plugin type ${typeName} must use a direct value import`,
		)
	}
	if (isBareSpecifier(binding.source)) {
		const packageName = packageNameOf(binding.source)
		return {
			entry:
				binding.source === packageName
					? { kind: 'package-root', packageName }
					: {
							kind: 'package-subpath',
							packageName,
							subpath: `.${binding.source.slice(packageName.length)}`,
						},
			exportName: binding.imported,
		}
	}
	const resolved = await options.resolve(binding.source)
	if (!resolved) {
		options.error(
			`[pluxel:plugin-provenance] ${id} could not resolve local Plugin import ${binding.source}`,
		)
	}
	if (options.packagePlan) {
		const publicEntry = [...options.packagePlan.publicEntries].find(
			([, entry]) => resolve(entry) === resolve(resolved),
		)
		if (publicEntry) {
			const publicAddress = [...options.packagePlan.addresses.values()].find(
				(address) =>
					address.exportName === binding.imported &&
					(address.entry.kind === 'package-root'
						? '.'
						: address.entry.kind === 'package-subpath'
							? address.entry.subpath
							: undefined) === publicEntry[0],
			)
			if (publicAddress) return publicAddress
		}
	}
	const direct = options.addresses.get(originKey(resolved, binding.imported))
	if (direct) return direct
	const source = await readFile(resolved, 'utf8').catch((): undefined => undefined)
	const ast = source ? parseStandaloneWithLang(source, resolved) : null
	if (!ast) {
		options.error(`[pluxel:plugin-provenance] ${id} could not inspect ${resolved}`)
	}
	const target = analyzeModule(ast)
	const moduleCache = new Map<string, Promise<ModuleAnalysis>>([
		[resolve(resolved), Promise.resolve(target)],
	])
	const readModule = (moduleId: string): Promise<ModuleAnalysis> => {
		const clean = resolve(moduleId)
		let pending = moduleCache.get(clean)
		if (!pending) {
			pending = readFile(clean, 'utf8').then((moduleCode) => {
				const moduleAst = parseStandaloneWithLang(moduleCode, clean)
				if (!moduleAst) {
					options.error(`[pluxel:plugin-provenance] ${id} could not inspect ${clean}`)
				}
				return analyzeModule(moduleAst)
			})
			moduleCache.set(clean, pending)
		}
		return pending
	}
	const origin = await resolveExportOrigin(
		resolved,
		binding.imported,
		readModule,
		new Set(),
		options.error,
	)
	if (origin) {
		const planned = options.addresses.get(originKey(origin.id, origin.className))
		if (planned) return planned
		const originModule = await readModule(origin.id)
		const sourceDefinitions = await sourceAddresses(
			originModule,
			origin.id,
			options.sourceSpaces,
			options.sourceFileRealpaths,
			options.packagePlan?.addresses,
		)
		const address = sourceDefinitions.get(originKey(origin.id, origin.className))
		if (address) return address
	}
	options.error(
		`[pluxel:plugin-provenance] ${id} ${binding.source}#${binding.imported} is not one unique Plugin export`,
	)
}

async function inferPackagePlan(
	id: string,
	packageOwnerCache: Map<string, Promise<string | undefined>>,
	inferredPackagePlans: Map<string, Promise<PackagePlan | undefined>>,
	error: (message: string) => never,
): Promise<PackagePlan | undefined> {
	const startDirectory = dirname(resolve(stripQuery(id)))
	let owner = packageOwnerCache.get(startDirectory)
	if (!owner) {
		owner = findNearestPackageJson(startDirectory)
		packageOwnerCache.set(startDirectory, owner)
	}
	const packageJsonPath = await owner
	if (!packageJsonPath) return undefined
	let plan = inferredPackagePlans.get(packageJsonPath)
	if (!plan) {
		plan = readFile(packageJsonPath, 'utf8').then((raw) => {
			let pkg: { exports?: unknown }
			try {
				pkg = JSON.parse(raw) as { exports?: unknown }
			} catch (cause) {
				throw new Error(`[pluxel:plugin-package] invalid JSON in ${packageJsonPath}`, {
					cause,
				})
			}
			if (!hasPluginSourceEntry(pkg.exports)) return undefined
			return createPackagePlan(packageJsonPath, error, 'infer')
		})
		inferredPackagePlans.set(packageJsonPath, plan)
	}
	return plan
}

async function createPackagePlan(
	packageJsonPath: string,
	error: (message: string) => never,
	mode: 'explicit' | 'infer' | 'inspect' = 'explicit',
): Promise<PackagePlan | undefined> {
	const resolvedPackageJson = resolve(packageJsonPath)
	const packageRoot = dirname(resolvedPackageJson)
	const raw = await readFile(resolvedPackageJson, 'utf8').catch((cause) => {
		throw new Error(`[pluxel:plugin-package] cannot read ${resolvedPackageJson}`, { cause })
	})
	const pkg = JSON.parse(raw) as { name?: unknown; exports?: unknown }
	const packageName = typeof pkg.name === 'string' && pkg.name.trim() ? pkg.name.trim() : undefined
	if (!packageName)
		error(`[pluxel:plugin-package] ${resolvedPackageJson} must declare package name`)
	const publicEntries = readSourceExportEntries(pkg.exports, packageRoot, error)
	const rootEntry = publicEntries.get('.') ?? publicEntries.values().next().value
	if (!rootEntry) {
		error(
			`[pluxel:plugin-package] ${packageName} a public export must expose executable source via @pluxel/hmr, @pluxel/source, development, or a TypeScript entry`,
		)
	}
	const cache = new Map<string, Promise<ModuleAnalysis>>()
	const readModule = (id: string): Promise<ModuleAnalysis> => {
		const clean = resolve(id)
		let pending = cache.get(clean)
		if (!pending) {
			pending = readFile(clean, 'utf8').then((code) => {
				const ast = parseStandaloneWithLang(code, clean)
				if (!ast) error(`[pluxel:plugin-package] failed to parse public entry module ${clean}`)
				return analyzeModule(ast)
			})
			cache.set(clean, pending)
		}
		return pending
	}

	const enumerate = async (
		entry: string,
		seen = new Set<string>(),
	): Promise<Map<string, ClassOrigin>> => {
		const clean = resolve(entry)
		if (seen.has(clean)) return new Map()
		seen.add(clean)
		const module = await readModule(clean)
		const out = new Map<string, ClassOrigin>()
		for (const exportName of module.exports.keys()) {
			const origin = await resolveExportOrigin(clean, exportName, readModule, seen, error)
			if (origin) out.set(exportName, origin)
		}
		for (const source of module.exportAll) {
			if (isBareSpecifier(source)) continue
			const targetId = await resolveLocalFile(source, clean)
			if (!targetId) error(`[pluxel:plugin-package] cannot resolve ${source} from ${clean}`)
			const nested = await enumerate(targetId, new Set(seen))
			for (const [name, origin] of nested)
				if (name !== 'default' && !out.has(name)) out.set(name, origin)
		}
		return out
	}

	const exportsByEntry = new Map<string, Map<string, ClassOrigin>>()
	let concreteCount = 0
	for (const [subpath, entry] of publicEntries) {
		const publicExports = await enumerate(entry)
		exportsByEntry.set(subpath, publicExports)
		concreteCount += [...publicExports.values()].filter((origin) => origin.raw.marked).length
		const module = await readModule(entry)
		for (const [exportName, target] of module.exports) {
			const binding = target.kind === 'local' ? module.imports.get(target.local) : undefined
			const source = target.kind === 'reexport' ? target.source : binding?.source
			if (source && isBareSpecifier(source) && /(?:Plugin|Backend)$/.test(exportName)) {
				error(
					`[pluxel:plugin-package] ${packageName} export ${subpath}#${exportName} re-exports a value from ${source}; cross-package Plugin re-exports are forbidden`,
				)
			}
		}
		for (const [exportName, origin] of publicExports) {
			if (origin.raw.basePluginSubclass && !origin.raw.marked && !origin.raw.abstract) {
				error(
					`[pluxel:plugin-package] ${packageName} export ${subpath}#${exportName} extends BasePlugin but is missing @Plugin`,
				)
			}
		}
	}
	if (concreteCount === 0 && mode === 'explicit') {
		error(`[pluxel:plugin-package] ${packageName} public entries do not export a marked Plugin`)
	}
	if (concreteCount === 0) {
		if (mode !== 'inspect') return undefined
		return { packageName, packageRoot, rootEntry, publicEntries, addresses: new Map() }
	}
	const addresses = new Map<string, PluginDefinitionAddress>()
	const namesByOrigin = new Map<string, string[]>()
	for (const [subpath, publicExports] of exportsByEntry) {
		for (const [exportName, origin] of publicExports) {
			if (!origin.raw.marked && !origin.raw.abstract) continue
			if (!isInside(packageRoot, origin.id)) {
				error(
					`[pluxel:plugin-package] ${packageName} export ${subpath}#${exportName} re-exports a Plugin from another package`,
				)
			}
			const key = originKey(origin.id, origin.className)
			const names = namesByOrigin.get(key) ?? []
			names.push(`${subpath}#${exportName}`)
			namesByOrigin.set(key, names)
			addresses.set(key, {
				entry:
					subpath === '.'
						? { kind: 'package-root', packageName }
						: { kind: 'package-subpath', packageName, subpath },
				exportName,
			})
		}
	}
	for (const names of namesByOrigin.values()) {
		if (names.length > 1) {
			error(
				`[pluxel:plugin-package] ${packageName} exports one Plugin constructor by multiple public names: ${names.join(', ')}`,
			)
		}
	}
	return { packageName, packageRoot, rootEntry, publicEntries, addresses }
}

async function resolveExportOrigin(
	id: string,
	exportName: string,
	readModule: (id: string) => Promise<ModuleAnalysis>,
	seen: Set<string>,
	error: (message: string) => never,
): Promise<ClassOrigin | undefined> {
	const clean = resolve(stripQuery(id))
	const key = `${clean}#${exportName}`
	if (seen.has(key)) return undefined
	seen.add(key)
	try {
		const module = await readModule(clean)
		const target = module.exports.get(exportName)
		if (target) {
			if (target.kind === 'reexport') {
				if (isBareSpecifier(target.source)) return undefined
				const targetId = await resolveLocalFile(target.source, clean)
				return targetId
					? resolveExportOrigin(targetId, target.imported, readModule, seen, error)
					: undefined
			}
			const raw = module.classes.get(target.local)
			if (raw) return { id: clean, className: target.local, raw }
			const binding = module.imports.get(target.local)
			if (!binding || isBareSpecifier(binding.source)) return undefined
			const targetId = await resolveLocalFile(binding.source, clean)
			return targetId
				? resolveExportOrigin(targetId, binding.imported, readModule, seen, error)
				: undefined
		}
		if (exportName === 'default') return undefined
		let found: ClassOrigin | undefined
		for (const source of module.exportAll) {
			if (isBareSpecifier(source)) continue
			const targetId = await resolveLocalFile(source, clean)
			if (!targetId) continue
			const candidate = await resolveExportOrigin(targetId, exportName, readModule, seen, error)
			if (!candidate) continue
			if (
				found &&
				originKey(found.id, found.className) !== originKey(candidate.id, candidate.className)
			) {
				error(
					`[pluxel:plugin-provenance] ${clean} export ${exportName} is ambiguous across local export-star branches`,
				)
			}
			found = candidate
		}
		return found
	} finally {
		seen.delete(key)
	}
}

async function resolveLocalFile(source: string, importer: string): Promise<string | undefined> {
	const base = isAbsolute(source) ? source : resolve(dirname(importer), source)
	const candidates = extname(base)
		? [base]
		: [
				...SOURCE_EXTENSIONS.map((extension) => `${base}${extension}`),
				...SOURCE_EXTENSIONS.map((extension) => resolve(base, `index${extension}`)),
			]
	for (const candidate of candidates) {
		try {
			await readFile(candidate)
			return resolve(candidate)
		} catch {
			// Try the next TypeScript/JavaScript source form.
		}
	}
	return undefined
}

function partOccurrences(
	raw: RawClass,
	analysis: ModuleAnalysis,
	id: string,
	error: (message: string) => never,
): readonly Readonly<{ fieldName: string; partName: string }>[] {
	const members = arrayOf((raw.node.body as AstNode | undefined)?.body)
	const occurrences: Array<Readonly<{ fieldName: string; partName: string }>> = []
	const directCalls = new Set<unknown>()
	const fields = new Set<string>()
	for (const rawMember of members) {
		const member = rawMember as AstNode
		if (member.type !== 'PropertyDefinition') continue
		const call = partsUse(member.value)
		if (!call) continue
		directCalls.add(call.start)
		if (!raw.marked && !raw.pluginPartSubclass) {
			error(
				`[pluxel:plugin-part] ${id} ${raw.name} declares this.$use.part() but is not a concrete @Plugin or PluginPart`,
			)
		}
		if (member.static === true) {
			error(`[pluxel:plugin-part] ${id} ${raw.name} this.$use.part() must be an instance field`)
		}
		if ((member.key as AstNode | undefined)?.type === 'PrivateIdentifier') {
			error(`[pluxel:plugin-part] ${id} ${raw.name} Part field must not use #private syntax`)
		}
		const fieldName = propertyName(member.key)
		if (!fieldName || member.computed === true) {
			error(`[pluxel:plugin-part] ${id} ${raw.name} Part field name must be static`)
		}
		if (fields.has(fieldName)) {
			error(`[pluxel:plugin-part] ${id} ${raw.name} declares duplicate Part field ${fieldName}`)
		}
		fields.add(fieldName)
		const args = arrayOf(call.arguments)
		const argument = args[0] as AstNode | undefined
		const partName = args.length === 1 ? readIdentifier(argument) : undefined
		if (!partName || argument?.type === 'SpreadElement') {
			error(
				`[pluxel:plugin-part] ${id} ${raw.name}.${fieldName} expects this.$use.part(PluginPartClass) with one value identifier`,
			)
		}
		const binding = analysis.imports.get(partName)
		if (binding?.typeOnly) {
			error(
				`[pluxel:plugin-part] ${id} ${raw.name}.${fieldName} Part ${partName} must use a value import`,
			)
		}
		const local = analysis.classes.get(partName)
		if (!binding && !local?.pluginPartSubclass) {
			error(
				`[pluxel:plugin-part] ${id} ${raw.name}.${fieldName} target ${partName} must be an imported value or direct PluginPart subclass`,
			)
		}
		occurrences.push(Object.freeze({ fieldName, partName }))
	}
	walkAst(raw.node, (node) => {
		if (node.type !== 'CallExpression' || !isPartsUseCall(node)) return
		if (!directCalls.has(node.start)) {
			error(
				`[pluxel:plugin-part] ${id} ${raw.name} this.$use.part() must be the complete initializer of a normal class field`,
			)
		}
	})
	return Object.freeze(occurrences)
}

function validateLocalPartContainment(
	owners: readonly PartOwnerFacts[],
	analysis: ModuleAnalysis,
	id: string,
	error: (message: string) => never,
): void {
	const edges = new Map(owners.map((owner) => [owner.className, owner.occurrences]))
	const visit = (name: string, path: readonly string[], ancestry: Set<string>) => {
		for (const occurrence of edges.get(name) ?? []) {
			if (!analysis.classes.get(occurrence.partName)?.pluginPartSubclass) continue
			const nextPath = [...path, occurrence.fieldName]
			if (ancestry.has(occurrence.partName)) {
				error(
					`[pluxel:plugin-part] ${id} local PluginPart containment cycle at ${nextPath.join('.')}`,
				)
			}
			const next = new Set([...ancestry, occurrence.partName])
			visit(occurrence.partName, nextPath, next)
		}
	}
	for (const raw of analysis.classes.values()) {
		if (!raw.marked) continue
		visit(raw.name, [], new Set([raw.name]))
	}
}

function validatePluginPartConstructor(
	raw: RawClass,
	id: string,
	error: (message: string) => never,
): void {
	if (raw.abstract) {
		error(`[pluxel:plugin-part] ${id} ${raw.name} must be concrete`)
	}
}

function validateCallerViewPrivateBrand(
	raw: RawClass,
	analysis: ModuleAnalysis,
	id: string,
	error: (message: string) => never,
): void {
	if (!participatesInPluginInheritance(raw, analysis)) return
	for (const value of arrayOf((raw.node.body as AstNode | undefined)?.body)) {
		const member = value as AstNode
		if (member.static === true) continue
		if ((member.key as AstNode | undefined)?.type !== 'PrivateIdentifier') continue
		error(
			`[pluxel:plugin-caller-view] plugin_caller_view_private_brand_unsupported: ${id} ${raw.name} declares an ECMAScript instance #private member; Plugin dependency facades require closure-backed or ordinary TypeScript-private state`,
		)
	}
}

function validateCallerViewCallableFields(
	raw: RawClass,
	analysis: ModuleAnalysis,
	id: string,
	error: (message: string) => never,
): void {
	if (!participatesInPluginInheritance(raw, analysis)) return
	for (const value of arrayOf((raw.node.body as AstNode | undefined)?.body)) {
		const member = value as AstNode
		if (member.static === true || member.type !== 'PropertyDefinition') continue
		const initializer = member.value as AstNode | undefined
		if (!initializer || !isStaticallyCallableFieldInitializer(initializer)) continue
		const name = propertyName(member.key) ?? '<computed>'
		error(
			`[pluxel:plugin-caller-view] plugin_caller_view_callable_field_unsupported: ${id} ${raw.name}.${name} is a function-valued instance field; Plugin dependency callable surfaces must use prototype methods`,
		)
	}
}

function validateCallerViewDeclaredFields(
	raw: RawClass,
	analysis: ModuleAnalysis,
	id: string,
	error: (message: string) => never,
): void {
	if (!participatesInPluginInheritance(raw, analysis)) return
	for (const value of arrayOf((raw.node.body as AstNode | undefined)?.body)) {
		const member = value as AstNode
		if (member.static === true || member.type !== 'PropertyDefinition' || member.declare !== true) {
			continue
		}
		const name = propertyName(member.key) ?? '<computed>'
		error(
			`[pluxel:plugin-caller-view] plugin_caller_view_declared_field_unsupported: ${id} ${raw.name}.${name} is a type-only declared instance field; Plugin dependency facades require construction-time fields or prototype methods`,
		)
	}
}

function isStaticallyCallableFieldInitializer(initializer: AstNode): boolean {
	if (initializer.type === 'ArrowFunctionExpression' || initializer.type === 'FunctionExpression') {
		return true
	}
	if (initializer.type !== 'CallExpression') return false
	const callee = initializer.callee as AstNode | undefined
	return callee?.type === 'MemberExpression' && propertyName(callee.property) === 'bind'
}

function participatesInPluginInheritance(raw: RawClass, analysis: ModuleAnalysis): boolean {
	if (raw.marked || raw.basePluginSubclass) return true
	for (const candidate of analysis.classes.values()) {
		if (!candidate.marked) continue
		const seen = new Set<string>()
		let current: RawClass | undefined = candidate
		while (current) {
			const baseName = readIdentifier(current.node.superClass)
			if (!baseName || seen.has(baseName)) break
			seen.add(baseName)
			const base = analysis.classes.get(baseName)
			if (!base) break
			if (base === raw) return true
			current = base
		}
	}
	return false
}

function partsUse(value: unknown): AstNode | undefined {
	return (dollarUseCall(value, 'part') as AstNode | null) ?? undefined
}

function isPartsUseCall(expression: AstNode): boolean {
	return Boolean(dollarUseCall(expression, 'part'))
}

function parameterTypeName(value: unknown): string | undefined {
	let node = value as AstNode | undefined
	if (node?.type === 'TSParameterProperty') node = node.parameter as AstNode | undefined
	const annotation = node?.typeAnnotation as AstNode | undefined
	const type =
		annotation?.type === 'TSTypeAnnotation' ? (annotation.typeAnnotation as AstNode) : annotation
	return simpleTypeReference(type)
}

function simpleTypeReference(value: unknown): string | undefined {
	const node = value as AstNode | undefined
	if (node?.type !== 'TSTypeReference' || node.typeArguments) return undefined
	return readIdentifier(node.typeName)
}

export function semanticHint(code: string): boolean {
	return /\b(?:Plugin|PluginPart|BasePlugin|PLUXEL_SPEC|definePluginRef|defineServiceRef|installRootService|installScopeService|installOwnerViewService)\b|\.\$use\s*\./.test(
		code,
	)
}

function packageNameOf(source: string): string {
	const clean = source.split(/[?#]/, 1)[0] ?? source
	const parts = clean.split('/')
	return clean.startsWith('@') ? `${parts[0]}/${parts[1]}` : parts[0]!
}

function isBareSpecifier(source: string): boolean {
	return !source.startsWith('.') && !source.startsWith('/') && !source.startsWith('\0')
}

function isInside(root: string, file: string): boolean {
	const path = relative(resolve(root), resolve(file))
	return path === '' || (!path.startsWith(`..${sep}`) && path !== '..' && !isAbsolute(path))
}

/** Internal projection of the compiler's normalized source mappings. */
export async function inspectSourceSpaces(
	root: string,
	configured?: PluginSemanticsPluginOptions['sourceSpaces'],
): Promise<Array<{ name: string; root: string }>> {
	const spaces = await resolveSourceSpaces(root, configured)
	return spaces.map((space) => ({
		name: space.name,
		root: space.realRoot,
	}))
}

async function resolveSourceSpaces(
	appRoot: string,
	configured: PluginSemanticsPluginOptions['sourceSpaces'],
): Promise<readonly ResolvedSourceSpace[]> {
	const declarations = [
		{ name: 'app', root: appRoot },
		...(configured ?? []).map((space) => ({
			name: space.name,
			root: resolve(appRoot, space.root),
		})),
	]
	const names = new Set<string>()
	const physicalRoots = new Map<string, string>()
	const spaces: ResolvedSourceSpace[] = []
	for (const declaration of declarations) {
		if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(declaration.name)) {
			throw new Error(`[pluxel:semantics] invalid source space ${JSON.stringify(declaration.name)}`)
		}
		if (names.has(declaration.name)) {
			throw new Error(
				`[pluxel:semantics] duplicate source space ${JSON.stringify(declaration.name)}`,
			)
		}
		names.add(declaration.name)
		let realRoot: string
		try {
			realRoot = await realpath(declaration.root)
		} catch (cause) {
			throw new Error(
				`[pluxel:semantics] source space ${declaration.name} root does not exist: ${declaration.root}`,
				{ cause },
			)
		}
		const duplicate = physicalRoots.get(realRoot)
		if (duplicate) {
			throw new Error(
				`[pluxel:semantics] source spaces ${duplicate} and ${declaration.name} resolve to the same root`,
			)
		}
		physicalRoots.set(realRoot, declaration.name)
		spaces.push({
			name: declaration.name,
			realRoot,
			depth: realRoot.split(sep).filter(Boolean).length,
		})
	}
	return Object.freeze(spaces.sort((left, right) => right.depth - left.depth))
}

async function canonicalSourceEntry(
	id: string,
	spaces: readonly ResolvedSourceSpace[],
	fileRealpaths: Map<string, Promise<string>>,
): Promise<Extract<PluginEntryAddress, { kind: 'source-entry' }>> {
	let realFilePromise = fileRealpaths.get(id)
	if (!realFilePromise) {
		realFilePromise = realpath(id)
		fileRealpaths.set(id, realFilePromise)
	}
	let realFile: string
	try {
		realFile = await realFilePromise
	} catch (cause) {
		fileRealpaths.delete(id)
		throw new Error(`[pluxel:semantics] Plugin source entry does not exist: ${id}`, {
			cause,
		})
	}
	for (const space of spaces) {
		const nativePath = relative(space.realRoot, realFile)
		if (
			!nativePath ||
			isAbsolute(nativePath) ||
			nativePath === '..' ||
			nativePath.startsWith(`..${sep}`)
		) {
			continue
		}
		const path = nativePath.split(sep).join('/')
		if (
			path.includes('\\') ||
			path.includes('?') ||
			path.includes('#') ||
			path.split('/').some((segment) => !segment || segment === '.' || segment === '..')
		) {
			throw new Error(
				`[pluxel:semantics] Plugin source entry cannot form a canonical POSIX path: ${realFile}`,
			)
		}
		return Object.freeze({ kind: 'source-entry', sourceSpace: space.name, path })
	}
	throw new Error(
		`[pluxel:semantics] Plugin source entry ${realFile} is outside configured source spaces; add an explicit sourceSpaces mapping or expose it as a public package named export`,
	)
}

function lexicalSourcePath(root: string, id: string): string {
	const nativePath = relative(resolve(root), resolve(id))
	if (
		!nativePath ||
		isAbsolute(nativePath) ||
		nativePath === '..' ||
		nativePath.startsWith(`..${sep}`)
	) {
		throw new Error(`[pluxel:semantics] ${id} is outside source space app`)
	}
	return nativePath.split(sep).join('/')
}

function definitionKey(address: PluginDefinitionAddress): string {
	return pluginDefinitionIndexKey(address)
}

function semanticModuleKey(id: string): string {
	return resolve(stripQuery(id))
}

function originKey(id: string, className: string): string {
	return `${semanticModuleKey(id)}\0${className}`
}

function stripQuery(id: string): string {
	const query = id.indexOf('?')
	const hash = id.indexOf('#')
	const cut = query === -1 ? hash : hash === -1 ? query : Math.min(query, hash)
	return cut === -1 ? id : id.slice(0, cut)
}

function propertyName(value: unknown): string | undefined {
	return readIdentifier(value) ?? readLiteralString(value)
}

function literalNumber(value: unknown): number | undefined {
	const node = value as { type?: unknown; value?: unknown } | undefined
	return node?.type === 'Literal' && typeof node.value === 'number' ? node.value : undefined
}

function arrayOf(value: unknown): unknown[] {
	return Array.isArray(value) ? value : []
}

function numberPosition(value: unknown, error: (message: string) => never, label: string): number {
	if (typeof value === 'number') return value
	return error(`[pluxel:semantics] cannot locate ${label}`)
}
