import {
	DetachedPluginTargetError,
	comparePluginDefinitionAddress,
	definePrebuild,
	formatPluginDefinitionReference,
	pluginDefinitionIndexKey,
	resolvePluginDefinitionAddress,
	type Context,
	type HostCatalogMode,
	type PluginDefinitionAddress,
	type PluginDefinitionTarget,
	type PrebuildKey,
} from '@pluxel/core'
import {
	coreContextScope,
	isPluginInitializing,
	ownerInvocationLifetime,
} from '@pluxel/core/internal'
import type { CorePluginLifecycleHooks } from '@pluxel/core/host'
import { Result, type AnyTaggedError } from 'better-result'
import { CommandConfigError, CommandNotFoundError, PublicationGoneError } from '../failures'
import { compareStrings } from '../internal/compare'
import { sameJsonFact } from '../internal/json'
import {
	buildSearchIndex,
	compileCommandSearchCorpus,
	extractInputPropertyKeys,
	mergeCommandSearchCorpora,
	normalizeSearchLocale,
	rankSearchIndex,
	validateCommandSearchCorpus,
	validatePrecompiledCommandSearch,
	type CommandSearchCorpus,
	type CommandSearchCorpusEntry,
	type CommandSearchCorpusLocaleText,
	type CommandTokenizer,
	type CompileCommandSearchCorpusOptions,
	type PrecompiledCommandSearch,
	type SearchBuildConfig,
	type SearchDocumentSource,
	type SearchIndex,
	type SearchTopMatch,
} from '../internal/search'
import type { CommandPresentation, PublishedCommandDescriptor } from '../types'
import type { HostCommandCallOptions } from './context'
import {
	dataEntries,
	isCommandGroup,
	readCommandDefinition,
	type AnyCommandDef,
	type CommandGroup,
	type commandDefinitionBrand,
} from './definition'

/** Pure canonical command address (serializable). */
export interface CommandAddress {
	readonly definition: PluginDefinitionAddress
	readonly name: string
	readonly [commandDefinitionBrand]?: never
}

/** Dynamic command lookup target accepting any PluginDefinitionTarget. */
export interface CommandTarget {
	readonly definition: PluginDefinitionTarget
	readonly name: string
	readonly [commandDefinitionBrand]?: never
}

export interface HostCommandDescriptor extends PublishedCommandDescriptor {
	readonly definition: PluginDefinitionAddress
}

export interface CommandCatalogSnapshot {
	readonly revision: number
	readonly descriptors: readonly HostCommandDescriptor[]
}

export interface HostCommandSearchOptions {
	readonly query?: string
	/** Target UI locale (e.g. `'zh-CN'`). Omit or pass `'en'` for canonical English tool discovery. */
	readonly locale?: string
	readonly limit?: number
	readonly filter?: (entry: HostCommandDescriptor) => boolean
}

export type HostCommandTopMatch = SearchTopMatch

export interface HostCommandSearchResult {
	readonly items: readonly HostCommandDescriptor[]
	readonly hasMore: boolean
	/** Objective term-coverage and identifier-match facts for `items[0]` when `query` is non-empty. */
	readonly topMatch?: HostCommandTopMatch
}

export interface CommandDirectorySearchConfig {
	readonly catalog?: HostCatalogMode
	readonly precompiled?: PrecompiledCommandSearch
	readonly tokenizer?: CommandTokenizer
}

export interface ExtractCommandSearchCorpusOptions {
	/**
	 * Locales to include alongside canonical `'en'` (e.g. `['en', 'zh-CN']`).
	 * When omitted, locales declared by `#i18n` `text(m.key)` resolvers are discovered automatically.
	 */
	readonly locales?: readonly string[]
}

export type PrecompilePluginCommandsSearchOptions = CompileCommandSearchCorpusOptions

/** Pluxel AOT prebuild artifact key read by `commands()` via `ctx.prebuild(CommandSearchPrebuild)`. */
export const CommandSearchPrebuild: PrebuildKey<PrecompiledCommandSearch> =
	definePrebuild<PrecompiledCommandSearch>({
		id: '@pluxel/commands/search',
		parse: (raw) => validatePrecompiledCommandSearch(raw, '@pluxel/commands/search'),
	})

/**
 * Package-stage AOT fragment key storing tokenizer-independent `CommandSearchCorpus` JSON
 * inside `<artifactRoot>/prebuild/manifest.json` so downstream app builds never re-execute
 * already packaged plugins.
 */
export const CommandSearchCorpusPrebuild: PrebuildKey<CommandSearchCorpus> =
	definePrebuild<CommandSearchCorpus>({
		id: '@pluxel/commands/search-corpus',
		parse: (raw) => validateCommandSearchCorpus(raw, '@pluxel/commands/search-corpus'),
	})

const DEFAULT_HOST_SEARCH_LIMIT = 8
const MAX_HOST_SEARCH_LIMIT = 50
const MAX_HOST_QUERY_LENGTH = 256
const MAX_CACHED_LOCALES = 8
const TEXT_IDENTITY = Symbol.for('pluxel.i18n.textIdentity')
const TEXT_LOCALES = Symbol.for('pluxel.i18n.textLocales')
const hostSearchOptionKeys = new Set(['query', 'locale', 'limit', 'filter'])

function compareHostDescriptors(left: HostCommandDescriptor, right: HostCommandDescriptor): number {
	return (
		comparePluginDefinitionAddress(left.definition, right.definition) ||
		compareStrings(left.name, right.name)
	)
}

function dynamicSourceSegments(definition: PluginDefinitionAddress): string[] {
	const segments: string[] = []
	if (definition.exportName) segments.push(definition.exportName)
	const { entry } = definition
	if (entry.kind === 'package-root' || entry.kind === 'package-subpath') {
		const pkgTail = entry.packageName.includes('/')
			? entry.packageName.slice(entry.packageName.lastIndexOf('/') + 1)
			: entry.packageName
		if (pkgTail) segments.push(pkgTail)
		if (entry.kind === 'package-subpath' && entry.subpath) {
			const subTail = entry.subpath.replace(/^\.\//, '')
			if (subTail) segments.push(subTail)
		}
	} else {
		const base = entry.path.split('/').at(-1) ?? entry.path
		const stem = base.replace(/\.[cm]?[jt]sx?$/i, '')
		if (stem) segments.push(stem)
	}
	return segments
}

function dynamicSearchSource(
	descriptor: PublishedCommandDescriptor,
	definition: PluginDefinitionAddress,
	presentation?: CommandPresentation,
	cacheKey: object = descriptor,
): SearchDocumentSource {
	const nameSegments = descriptor.name.split('.')
	const title = presentation ? presentation.title : descriptor.title
	const description = presentation ? presentation.description : descriptor.description
	return {
		key: cacheKey,
		lowerPath: descriptor.name.toLowerCase(),
		lastSegment: nameSegments.at(-1)!.toLowerCase(),
		pathSegments: [...dynamicSourceSegments(definition), ...nameSegments],
		...(title !== undefined ? { title } : {}),
		...(descriptor.keywords !== undefined ? { keywords: descriptor.keywords } : {}),
		description,
		inputSchema: descriptor.inputSchema,
	}
}

/**
 * Extract pure JSON, tokenizer-independent `CommandSearchCorpus` metadata from static
 * `definePluginCommands()` trees across their declared `#i18n` locales.
 */
export function extractCommandSearchCorpus(
	definitions: readonly (CommandGroup | AnyCommandDef)[],
	options?: ExtractCommandSearchCorpusOptions,
): CommandSearchCorpus {
	if (!Array.isArray(definitions)) {
		throw new CommandConfigError({
			message: 'Expected an array of command groups or definitions for extractCommandSearchCorpus',
		})
	}
	if (options !== undefined) {
		if (typeof options !== 'object' || options === null || Array.isArray(options)) {
			throw new CommandConfigError({
				message: 'Expected extractCommandSearchCorpus options to be an object',
			})
		}
		for (const key of Reflect.ownKeys(options)) {
			if (key !== 'locales') {
				throw new CommandConfigError({
					message: `Unknown extractCommandSearchCorpus option ${String(key)}`,
					details: { field: String(key) },
				})
			}
		}
		if (
			options.locales !== undefined &&
			(!Array.isArray(options.locales) ||
				options.locales.some((loc) => typeof loc !== 'string' || !loc.trim()))
		) {
			throw new CommandConfigError({
				message:
					'Expected extractCommandSearchCorpus locales to be an array of non-empty locale strings',
				details: { field: 'locales' },
			})
		}
	}

	const collected: NonNullable<ReturnType<typeof readCommandDefinition>>[] = []
	const visited = new Set<unknown>()
	const collect = (node: unknown, label: string): void => {
		const single = readCommandDefinition(node)
		if (single) {
			collected.push(single)
			return
		}
		if (!isCommandGroup(node)) {
			throw new CommandConfigError({
				message: `Expected a CommandDef or CommandGroup from definePluginCommands() at ${label}`,
			})
		}
		if (visited.has(node)) return
		visited.add(node)
		for (const [key, child] of dataEntries(node, label)) {
			collect(child, `${label}.${key}`)
		}
	}
	for (let i = 0; i < definitions.length; i++) {
		collect(definitions[i], `definitions[${i}]`)
	}

	const targetLocales = new Map<string, string>([['en', 'en']])
	if (options?.locales) {
		for (const raw of options.locales) {
			const norm = normalizeSearchLocale(raw)
			if (!targetLocales.has(norm)) targetLocales.set(norm, raw.trim())
		}
	} else {
		for (const meta of collected) {
			for (const candidate of [meta.spec.title, meta.spec.description]) {
				if (typeof candidate !== 'function') continue
				const declared = Reflect.get(candidate, TEXT_LOCALES)
				if (!Array.isArray(declared)) continue
				for (const raw of declared) {
					if (typeof raw !== 'string' || !raw.trim()) continue
					const norm = normalizeSearchLocale(raw)
					if (!targetLocales.has(norm)) targetLocales.set(norm, raw.trim())
				}
			}
		}
	}

	const entries: CommandSearchCorpusEntry[] = collected.map((meta) => {
		const plan = meta.plan()
		const { descriptor } = plan
		const nameSegments = descriptor.name.split('.')
		const locales: Record<string, CommandSearchCorpusLocaleText> = {}
		for (const [normLocale, rawLocale] of targetLocales) {
			const presentation = normLocale === 'en' ? undefined : plan.present(rawLocale)
			const title = presentation ? presentation.title : descriptor.title
			const description = presentation ? presentation.description : descriptor.description
			locales[normLocale] = Object.freeze({
				...(title !== undefined ? { title } : {}),
				description,
			})
		}
		return Object.freeze({
			lowerPath: descriptor.name.toLowerCase(),
			lastSegment: nameSegments.at(-1)!.toLowerCase(),
			pathSegments: Object.freeze([...dynamicSourceSegments(meta.definition), ...nameSegments]),
			...(descriptor.keywords !== undefined
				? { keywords: Object.freeze([...descriptor.keywords]) }
				: {}),
			paramKeys: Object.freeze([...extractInputPropertyKeys(descriptor.inputSchema)]),
			locales: Object.freeze(locales),
		})
	})

	return mergeCommandSearchCorpora([Object.freeze({ schemaVersion: 1, entries })])
}

/**
 * Pre-tokenize static `definePluginCommands()` trees across one or more locales at build time
 * into a portable JSON artifact for Serverless Workers or instant Serverful cold starts.
 */
export function precompilePluginCommandsSearch(
	definitions: readonly (CommandGroup | AnyCommandDef)[],
	options?: PrecompilePluginCommandsSearchOptions,
): PrecompiledCommandSearch {
	if (options !== undefined) {
		if (typeof options !== 'object' || options === null || Array.isArray(options)) {
			throw new CommandConfigError({
				message: 'Expected precompilePluginCommandsSearch options to be an object',
			})
		}
		for (const key of Reflect.ownKeys(options)) {
			if (key !== 'locales' && key !== 'tokenizer') {
				throw new CommandConfigError({
					message: `Unknown precompilePluginCommandsSearch option ${String(key)}`,
					details: { field: String(key) },
				})
			}
		}
	}
	const corpus = extractCommandSearchCorpus(
		definitions,
		options?.locales !== undefined ? { locales: options.locales } : undefined,
	)
	return compileCommandSearchCorpus(corpus, options)
}

function parseHostSearchOptions(rawOptions: HostCommandSearchOptions | undefined): {
	readonly query: string
	readonly locale?: string
	readonly limit: number
	readonly filter?: (entry: HostCommandDescriptor) => boolean
} {
	if (rawOptions !== undefined) {
		if (typeof rawOptions !== 'object' || rawOptions === null || Array.isArray(rawOptions)) {
			throw new TypeError('Expected an options object for commands.search')
		}
		for (const key of Reflect.ownKeys(rawOptions)) {
			if (typeof key !== 'string' || !hostSearchOptionKeys.has(key)) {
				throw new TypeError(`Unknown option ${String(key)} in commands.search`)
			}
		}
	}
	const rawQuery = rawOptions?.query
	if (
		rawQuery !== undefined &&
		(typeof rawQuery !== 'string' || rawQuery.length > MAX_HOST_QUERY_LENGTH)
	) {
		throw new TypeError(
			`commands.search query must be a string of at most ${MAX_HOST_QUERY_LENGTH} characters`,
		)
	}
	const rawLocale = rawOptions?.locale
	if (rawLocale !== undefined && (typeof rawLocale !== 'string' || !rawLocale.trim())) {
		throw new TypeError('commands.search locale must be a non-empty string')
	}
	const limit = rawOptions?.limit === undefined ? DEFAULT_HOST_SEARCH_LIMIT : rawOptions.limit
	if (
		typeof limit !== 'number' ||
		!Number.isSafeInteger(limit) ||
		limit < 1 ||
		limit > MAX_HOST_SEARCH_LIMIT
	) {
		throw new TypeError(
			`commands.search limit must be an integer between 1 and ${MAX_HOST_SEARCH_LIMIT}`,
		)
	}
	const filter = rawOptions?.filter
	if (filter !== undefined && typeof filter !== 'function') {
		throw new TypeError('commands.search filter must be a function')
	}
	return {
		query: rawQuery?.trim() ?? '',
		...(rawLocale !== undefined ? { locale: rawLocale.trim() } : {}),
		limit,
		...(filter !== undefined ? { filter } : {}),
	}
}

/** A local reference to exactly one committed registration, without holding an invocation lease. */
export interface CommandPublication {
	readonly descriptor: HostCommandDescriptor
	readonly current: boolean
	execute(input: unknown, call?: HostCommandCallOptions): Promise<Result<unknown, AnyTaggedError>>
}

type CommandLookupTarget = CommandTarget | AnyCommandDef

function readAddress(target: CommandLookupTarget): CommandAddress | undefined {
	if (!target || typeof target !== 'object') return undefined
	try {
		const definition = resolvePluginDefinitionAddress(target.definition)
		const name = target.name
		if (typeof name === 'string' && name) return { definition, name }
	} catch (error) {
		if (error instanceof DetachedPluginTargetError) throw error
		// Invalid dynamic addresses have no published member.
	}
	return undefined
}

type Binding = {
	readonly descriptor: HostCommandDescriptor
	readonly spec: object
	readonly present: (locale?: string) => CommandPresentation
	readonly hasDynamicText: boolean
	execute(
		input: unknown,
		context?: HostCommandCallOptions,
	): Promise<Result<unknown, AnyTaggedError>>
}

type Member = Binding & { published(): boolean }
type Members = Map<string, Member>

// Only the directory owns the registration. Revocation is synchronous even while the
// member is still reachable through a pending invocation or its registration disposable.
function publication(member: Member): CommandPublication {
	const ref = new WeakRef(member)
	return Object.freeze({
		descriptor: member.descriptor,
		get current() {
			return ref.deref()?.published() ?? false
		},
		async execute(input: unknown, call?: HostCommandCallOptions) {
			const live = ref.deref()
			if (!live?.published())
				return Result.err(
					new PublicationGoneError({ message: 'Command registration is no longer current' }),
				)
			return live.execute(input, call)
		},
	})
}

export function validateCommandDirectorySearchConfig(
	searchConfig?: CommandDirectorySearchConfig,
): SearchBuildConfig {
	const catalog = searchConfig?.catalog ?? 'open'
	const precompiled =
		searchConfig?.precompiled === undefined
			? undefined
			: validatePrecompiledCommandSearch(searchConfig.precompiled, '@pluxel/commands/search')
	return {
		catalog,
		...(precompiled ? { precompiled } : {}),
		...(searchConfig?.tokenizer ? { tokenizer: searchConfig.tokenizer } : {}),
	}
}

/** One committed definition map per Host. A candidate generation and its Parts stage into a private member map. */
export class CommandDirectory {
	readonly #generations = new WeakMap<Context, Members>()
	#published = new Map<string, Members>()
	readonly #listeners = new Set<(revision: number) => void | Promise<void>>()
	readonly #searchConfig: SearchBuildConfig
	#notifyPending = false
	#snapshot?: CommandCatalogSnapshot
	#searchIndices?: {
		readonly revision: number
		readonly byLocale: Map<string, SearchIndex<HostCommandDescriptor>>
	}
	#revision = 0

	constructor(
		private readonly onSubscriberError: (error: unknown) => void,
		searchConfig?: CommandDirectorySearchConfig,
	) {
		this.#searchConfig = validateCommandDirectorySearchConfig(searchConfig)
	}

	readonly lifecycle: CorePluginLifecycleHooks = {
		publishCommit: ({ stopped, started }) => {
			const changed = new Map<string, Members | undefined>()
			for (const ctx of stopped) {
				const key = pluginDefinitionIndexKey(ctx.pluginInfo.definitionAddress)
				const published = this.#published.get(key)
				if (published && this.#generations.get(ctx) === published) changed.set(key, undefined)
			}
			for (const ctx of started) {
				const members = this.#generations.get(ctx)
				if (members?.size)
					changed.set(pluginDefinitionIndexKey(ctx.pluginInfo.definitionAddress), members)
			}
			let visibleChange = false
			for (const [key, members] of changed) {
				const prior = this.#published.get(key)
				if (members) this.#published.set(key, members)
				else this.#published.delete(key)
				visibleChange ||= !sameMembers(prior, members)
			}
			if (visibleChange) this.#changed()
		},
	}

	/** Report the latest committed revision once per microtask after a visible directory change. */
	subscribe(listener: (revision: number) => void | Promise<void>): () => void {
		if (typeof listener !== 'function') throw new TypeError('Expected a Command directory listener')
		this.#listeners.add(listener)
		return () => {
			this.#listeners.delete(listener)
		}
	}

	snapshot(): CommandCatalogSnapshot {
		if (this.#snapshot) return this.#snapshot
		const descriptors = Array.from(this.#published.values()).flatMap((members) =>
			Array.from(members.values(), (member) => member.descriptor),
		)
		descriptors.sort(compareHostDescriptors)
		this.#snapshot = Object.freeze({
			revision: this.#revision,
			descriptors: Object.freeze(descriptors),
		})
		return this.#snapshot
	}

	#getSearchIndex(
		snapshot: CommandCatalogSnapshot,
		rawLocale?: string,
	): SearchIndex<HostCommandDescriptor> {
		const normLocale = normalizeSearchLocale(rawLocale)
		if (!this.#searchIndices || this.#searchIndices.revision !== snapshot.revision) {
			this.#searchIndices = { revision: snapshot.revision, byLocale: new Map() }
		}
		const existing = this.#searchIndices.byLocale.get(normLocale)
		if (existing) return existing

		const index =
			normLocale === 'en'
				? buildSearchIndex(
						snapshot.descriptors,
						(descriptor) => dynamicSearchSource(descriptor, descriptor.definition),
						{ ...this.#searchConfig, locale: 'en' },
					)
				: (() => {
						const byDescriptor = new Map<HostCommandDescriptor, Member>()
						for (const members of this.#published.values()) {
							for (const member of members.values()) {
								byDescriptor.set(member.descriptor, member)
							}
						}
						const targetLocale = rawLocale ?? normLocale
						return buildSearchIndex(
							snapshot.descriptors,
							(descriptor) => {
								const member = byDescriptor.get(descriptor)
								const presentation = member ? member.present(targetLocale) : undefined
								return dynamicSearchSource(
									descriptor,
									descriptor.definition,
									presentation,
									descriptor,
								)
							},
							{ ...this.#searchConfig, locale: normLocale },
						)
					})()

		if (this.#searchIndices.byLocale.size >= MAX_CACHED_LOCALES) {
			const oldest = this.#searchIndices.byLocale.keys().next().value
			if (oldest !== undefined) this.#searchIndices.byLocale.delete(oldest)
		}
		this.#searchIndices.byLocale.set(normLocale, index)
		return index
	}

	search(options?: HostCommandSearchOptions): HostCommandSearchResult {
		const { query, locale, limit, filter } = parseHostSearchOptions(options)
		const snapshot = this.snapshot()
		if (!query) {
			if (this.#searchConfig.catalog === 'fixed' && this.#searchConfig.precompiled) {
				// Validate prebuilt coverage eagerly even on empty overview queries on fixed-catalog Hosts.
				this.#getSearchIndex(snapshot, locale)
			}
			const items: HostCommandDescriptor[] = []
			let hasMore = false
			for (const descriptor of snapshot.descriptors) {
				if (filter && !filter(descriptor)) continue
				if (items.length === limit) {
					hasMore = true
					break
				}
				items.push(descriptor)
			}
			return Object.freeze({ items: Object.freeze(items), hasMore })
		}
		const index = this.#getSearchIndex(snapshot, locale)
		const { items: ranked, topMatch } = rankSearchIndex(index, {
			query,
			limit: limit + 1,
			compareOrder: compareHostDescriptors,
			...(filter !== undefined ? { filter } : {}),
		})
		const hasMore = ranked.length > limit
		const items = hasMore ? ranked.slice(0, limit) : ranked
		return Object.freeze({
			items: Object.freeze(items),
			hasMore,
			...(items.length > 0 && topMatch ? { topMatch } : {}),
		})
	}

	present(
		targets: readonly CommandLookupTarget[],
		locale?: string,
	): readonly (CommandPresentation | null)[] {
		if (!Array.isArray(targets)) {
			throw new TypeError('Expected an array of command targets')
		}
		if (locale !== undefined && typeof locale !== 'string') {
			throw new TypeError('Expected locale to be a string')
		}
		const results: (CommandPresentation | null)[] = []
		for (const target of targets) {
			const resolved = this.#resolve(target)
			results.push(resolved.isOk() ? resolved.value.present(locale) : null)
		}
		return Object.freeze(results)
	}

	#resolve(
		target: CommandLookupTarget,
	): Result<Member, CommandNotFoundError | PublicationGoneError> {
		const metadata = readCommandDefinition(target)
		const address = metadata ?? readAddress(target)
		if (!address) return Result.err(new CommandNotFoundError({ message: 'Invalid command target' }))
		const { definition, name } = address
		const member = this.#published.get(pluginDefinitionIndexKey(definition))?.get(name)
		if (!member)
			return Result.err(
				new CommandNotFoundError({
					message: `No command ${name} on ${formatPluginDefinitionReference(definition)}`,
				}),
			)
		if (metadata && member.spec !== metadata.spec)
			return Result.err(
				new PublicationGoneError({ message: 'Command definition is no longer current' }),
			)
		return Result.ok(member)
	}

	capture(
		target: CommandLookupTarget,
	): Result<CommandPublication, CommandNotFoundError | PublicationGoneError> {
		return this.#resolve(target).map(publication)
	}

	async execute(
		target: CommandLookupTarget,
		input: unknown,
		context?: HostCommandCallOptions,
	): Promise<Result<unknown, AnyTaggedError>> {
		const resolved = this.#resolve(target)
		if (resolved.isErr()) return resolved
		return resolved.value.execute(input, context)
	}

	register(owner: Context, binding: Binding): { published: () => boolean; dispose: () => void } {
		if (!isPluginInitializing(owner) || ownerInvocationLifetime(owner).closed)
			throw new CommandConfigError({ message: 'Register commands during Plugin or Part init()' })
		const generation = coreContextScope(owner)
		const { name, definition } = binding.descriptor
		const key = pluginDefinitionIndexKey(definition)
		let members = this.#generations.get(generation)
		if (!members) this.#generations.set(generation, (members = new Map()))
		if (members.has(name))
			throw new CommandConfigError({
				message: `Command ${name} already registered on ${formatPluginDefinitionReference(definition)}`,
				details: {
					definition: formatPluginDefinitionReference(definition),
					command: name,
					reason: 'duplicate',
				},
			})
		const published = () => this.#published.get(key)?.get(name) === member
		const member: Member = { ...binding, published }
		members.set(name, member)
		const dispose = () => {
			if (members.get(name) !== member) return
			const visible = published()
			members.delete(name)
			if (!visible) return
			if (members.size === 0) this.#published.delete(key)
			this.#changed()
		}
		return { published, dispose }
	}

	#changed(): void {
		this.#revision++
		this.#snapshot = undefined
		if (this.#listeners.size === 0 || this.#notifyPending) return
		this.#notifyPending = true
		queueMicrotask(() => {
			this.#notifyPending = false
			const revision = this.#revision
			const listeners = [...this.#listeners]
			for (const listener of listeners) {
				try {
					void Promise.resolve(listener(revision)).catch(this.onSubscriberError)
				} catch (error) {
					this.onSubscriberError(error)
				}
			}
		})
	}
}

function readTextIdentity(value: unknown): string | undefined {
	if (typeof value === 'string') return 's:' + value
	if (typeof value === 'function') {
		const id: unknown = Reflect.get(value, TEXT_IDENTITY)
		if (typeof id === 'string') return 'i:' + id
	}
	return undefined
}

function sameSpecText(leftSpec: object, rightSpec: object): boolean {
	if (leftSpec === rightSpec) return true
	if ((import.meta.pluxel?.catalog ?? 'open') === 'fixed') return false
	const left = leftSpec as { readonly title?: unknown; readonly description?: unknown }
	const right = rightSpec as { readonly title?: unknown; readonly description?: unknown }
	const leftDesc = readTextIdentity(left.description)
	const rightDesc = readTextIdentity(right.description)
	if (!leftDesc || leftDesc !== rightDesc) return false
	if (left.title === undefined && right.title === undefined) return true
	const leftTitle = readTextIdentity(left.title)
	const rightTitle = readTextIdentity(right.title)
	return Boolean(leftTitle && leftTitle === rightTitle)
}

function sameMembers(left: Members | undefined, right: Members | undefined): boolean {
	if (left === right) return true
	if (!left || !right || left.size !== right.size) return false
	for (const [name, leftMember] of left) {
		const rightMember = right.get(name)
		if (!rightMember) return false
		if (!sameJsonFact(leftMember.descriptor, rightMember.descriptor)) return false
		if (
			(leftMember.hasDynamicText || rightMember.hasDynamicText) &&
			!sameSpecText(leftMember.spec, rightMember.spec)
		) {
			return false
		}
	}
	return true
}
