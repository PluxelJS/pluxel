import {
	DetachedPluginTargetError,
	comparePluginDefinitionAddress,
	formatPluginDefinitionReference,
	pluginDefinitionIndexKey,
	resolvePluginDefinitionAddress,
	type Context,
	type PluginDefinitionAddress,
	type PluginDefinitionTarget,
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
	rankSearchIndex,
	type SearchDocumentSource,
	type SearchIndex,
} from '../internal/search'
import type { CommandPresentation, PublishedCommandDescriptor } from '../types'
import type { HostCommandCallOptions } from './context'
import {
	readCommandDefinition,
	type AnyCommandDef,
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
	readonly limit?: number
	readonly filter?: (entry: HostCommandDescriptor) => boolean
}

export interface HostCommandSearchResult {
	readonly items: readonly HostCommandDescriptor[]
	readonly hasMore: boolean
	/** Present and `true` when `items[0]` is the sole match, a unique exact identifier match, or strictly leads `items[1]` in query content-word coverage. */
	readonly unambiguousTop?: true
}

const DEFAULT_HOST_SEARCH_LIMIT = 8
const MAX_HOST_SEARCH_LIMIT = 50
const MAX_HOST_QUERY_LENGTH = 256
const hostSearchOptionKeys = new Set(['query', 'limit', 'filter'])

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

function dynamicSearchSource(descriptor: HostCommandDescriptor): SearchDocumentSource {
	const nameSegments = descriptor.name.split('.')
	return {
		key: descriptor,
		lowerPath: descriptor.name.toLowerCase(),
		lastSegment: nameSegments.at(-1)!.toLowerCase(),
		pathSegments: [...dynamicSourceSegments(descriptor.definition), ...nameSegments],
		...(descriptor.title !== undefined ? { title: descriptor.title } : {}),
		...(descriptor.keywords !== undefined ? { keywords: descriptor.keywords } : {}),
		description: descriptor.description,
		inputSchema: descriptor.inputSchema,
	}
}

function parseHostSearchOptions(rawOptions: HostCommandSearchOptions | undefined): {
	readonly query: string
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

/** One committed definition map per Host. A candidate generation and its Parts stage into a private member map. */
export class CommandDirectory {
	readonly #generations = new WeakMap<Context, Members>()
	#published = new Map<string, Members>()
	readonly #listeners = new Set<(revision: number) => void | Promise<void>>()
	#notifyPending = false
	#snapshot?: CommandCatalogSnapshot
	#searchIndex?: { readonly revision: number; readonly index: SearchIndex<HostCommandDescriptor> }
	#revision = 0

	constructor(private readonly onSubscriberError: (error: unknown) => void) {}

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

	#getSearchIndex(snapshot: CommandCatalogSnapshot): SearchIndex<HostCommandDescriptor> {
		if (this.#searchIndex && this.#searchIndex.revision === snapshot.revision) {
			return this.#searchIndex.index
		}
		const index = buildSearchIndex(snapshot.descriptors, dynamicSearchSource)
		this.#searchIndex = { revision: snapshot.revision, index }
		return index
	}

	search(options?: HostCommandSearchOptions): HostCommandSearchResult {
		const { query, limit, filter } = parseHostSearchOptions(options)
		const snapshot = this.snapshot()
		if (!query) {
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
		const index = this.#getSearchIndex(snapshot)
		const { items: ranked, unambiguousTop } = rankSearchIndex(index, {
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
			...(items.length > 0 && unambiguousTop ? { unambiguousTop: true as const } : {}),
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

function sameMembers(left: Members | undefined, right: Members | undefined): boolean {
	if (left === right) return true
	if (!left || !right || left.size !== right.size) return false
	for (const [name, leftMember] of left) {
		const rightMember = right.get(name)
		if (!rightMember) return false
		if (!sameJsonFact(leftMember.descriptor, rightMember.descriptor)) return false
		if (
			(leftMember.hasDynamicText || rightMember.hasDynamicText) &&
			leftMember.spec !== rightMember.spec
		) {
			return false
		}
	}
	return true
}
