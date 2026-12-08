import {
	comparePluginNodeAddress,
	formatPluginNodeReference,
	parsePluginNodeAddress,
	pluginNodeIndexKey,
	type Context,
	type PluginNodeAddress,
} from '@pluxel/core'
import {
	coreContextScope,
	isPluginInitializing,
	ownerInvocationLifetime,
} from '@pluxel/core/internal'
import type { CorePluginLifecycleHooks } from '@pluxel/core/host'
import type { AnyTaggedError } from '@pluxel/core/better-result'
import { CommandError, CommandNotFoundError, PublicationGoneError, Result } from '@pluxel/commands'
import { sameJsonFact, type PublishedCommandDescriptor } from '@pluxel/commands/internal'
import type { HostCommandCall } from './context'
import type { commandDefinitionBrand } from './definition'

export interface CommandTarget {
	readonly node: PluginNodeAddress
	readonly name: string
	readonly [commandDefinitionBrand]?: never
}

export interface HostCommandDescriptor extends PublishedCommandDescriptor {
	readonly node: PluginNodeAddress
}

export interface CommandCatalogSnapshot {
	readonly revision: number
	readonly descriptors: readonly HostCommandDescriptor[]
}

const sortedSnapshots = new WeakSet<CommandCatalogSnapshot>()

/** Only directory snapshots guarantee that equal node keys occupy a contiguous range. */
export function visitNodeDescriptors(
	snapshot: CommandCatalogSnapshot,
	key: string,
	visit: (descriptor: HostCommandDescriptor) => void,
): void {
	const { descriptors } = snapshot
	const sorted = sortedSnapshots.has(snapshot)
	let start = 0
	let end = descriptors.length
	// Finish short ranges in the same scan that delivers the matching members.
	while (sorted && end - start > 16) {
		const middle = Math.floor((start + end) / 2)
		if (pluginNodeIndexKey(descriptors[middle]!.node) < key) start = middle + 1
		else end = middle
	}
	for (let i = start; i < descriptors.length; i++) {
		const descriptor = descriptors[i]!
		const nodeKey = pluginNodeIndexKey(descriptor.node)
		if (nodeKey === key) visit(descriptor)
		else if (sorted && nodeKey > key) break
	}
}

type Member = {
	readonly descriptor: HostCommandDescriptor
	readonly definition: object
	execute(input: unknown, context?: HostCommandCall): Promise<Result<unknown, AnyTaggedError>>
}

type Members = Map<string, Member>

/** One committed node map per Host. A candidate generation and its Parts stage into a private member map. */
export class CommandDirectory {
	readonly #generations = new WeakMap<Context, Members>()
	#published = new Map<string, Members>()
	readonly #listeners = new Set<(revision: number) => void | Promise<void>>()
	#notifyPending = false
	#snapshot?: CommandCatalogSnapshot
	#revision = 0

	constructor(private readonly onSubscriberError: (error: unknown) => void) {}

	readonly lifecycle: CorePluginLifecycleHooks = {
		publishCommit: ({ stopped, started }) => {
			const changed = new Map<string, Members | undefined>()
			for (const ctx of stopped) {
				const key = pluginNodeIndexKey(ctx.pluginInfo.nodeAddress)
				const published = this.#published.get(key)
				if (published && this.#generations.get(ctx) === published) changed.set(key, undefined)
			}
			for (const ctx of started) {
				const members = this.#generations.get(ctx)
				if (members?.size) changed.set(pluginNodeIndexKey(ctx.pluginInfo.nodeAddress), members)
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
		descriptors.sort(
			(a, b) =>
				comparePluginNodeAddress(a.node, b.node) ||
				(a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
		)
		this.#snapshot = Object.freeze({
			revision: this.#revision,
			descriptors: Object.freeze(descriptors),
		})
		sortedSnapshots.add(this.#snapshot)
		return this.#snapshot
	}

	async execute(
		target: CommandTarget,
		input: unknown,
		context: HostCommandCall = {},
		definition?: object,
	): Promise<Result<unknown, AnyTaggedError>> {
		let address: PluginNodeAddress
		let name: string
		try {
			address = parsePluginNodeAddress(target.node)
			name = target.name
			if (typeof name !== 'string' || !name) throw new TypeError('Invalid command name')
		} catch {
			return Result.err(new CommandNotFoundError({ message: 'Invalid command target' }))
		}
		const member = this.#published.get(pluginNodeIndexKey(address))?.get(name)
		if (member) {
			if (definition && member.definition !== definition)
				return Result.err(
					new PublicationGoneError({ message: 'Command definition is no longer current' }),
				)
			return member.execute(input, context)
		}
		return Result.err(
			new CommandNotFoundError({
				message: `No command ${name} on ${formatPluginNodeReference(address)}`,
			}),
		)
	}

	register(owner: Context, member: Member) {
		if (!isPluginInitializing(owner) || ownerInvocationLifetime(owner).closed)
			throw new CommandError('COMMAND_CONFIG', 'Register commands during Plugin or Part init()')
		const generation = coreContextScope(owner)
		const key = pluginNodeIndexKey(member.descriptor.node)
		const name = member.descriptor.name
		let members = this.#generations.get(generation)
		if (!members) this.#generations.set(generation, (members = new Map()))
		if (members.has(name))
			throw new CommandError(
				'COMMAND_CONFIG',
				`Command ${name} already registered on ${formatPluginNodeReference(member.descriptor.node)}`,
				{
					details: {
						node: formatPluginNodeReference(member.descriptor.node),
						command: name,
						reason: 'duplicate',
					},
				},
			)
		members.set(name, member)
		const published = () => this.#published.get(key) === members && members.get(name) === member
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
	for (const [name, member] of left) {
		if (!sameJsonFact(member.descriptor, right.get(name)?.descriptor)) return false
	}
	return true
}
