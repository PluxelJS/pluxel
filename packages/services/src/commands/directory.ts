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
import { CommandError, Result, type CommandFailure } from '@pluxel/commands'
import type { PublishedCommandDescriptor } from '@pluxel/commands/internal'
import type { HostCommandCall } from './service'

export interface CommandTarget {
	readonly node: PluginNodeAddress
	readonly name: string
}

export interface HostCommandDescriptor extends PublishedCommandDescriptor {
	readonly node: PluginNodeAddress
}

export interface CommandCatalogSnapshot {
	readonly revision: number
	readonly descriptors: readonly HostCommandDescriptor[]
}

type Member = {
	readonly descriptor: HostCommandDescriptor
	execute(input: unknown, context: HostCommandCall): Promise<Result<unknown, CommandFailure>>
}

type Members = Map<string, Member>

/** One committed node map per Host. A candidate generation and its Parts stage into a private member map. */
export class CommandDirectory {
	readonly #generations = new WeakMap<Context, Members>()
	#published = new Map<string, Members>()
	#prepared?: Map<string, Members>
	#snapshot?: CommandCatalogSnapshot
	#revision = 0

	readonly lifecycle: CorePluginLifecycleHooks = {
		prepareCommit: ({ stopped, started }) => {
			let next: Map<string, Members> | undefined
			for (const ctx of stopped) {
				const key = pluginNodeIndexKey(ctx.pluginInfo.nodeAddress)
				const published = this.#published.get(key)
				if (!published || this.#generations.get(ctx) !== published) continue
				next ??= new Map(this.#published)
				next.delete(key)
			}
			for (const ctx of started) {
				const members = this.#generations.get(ctx)
				if (!members?.size) continue
				next ??= new Map(this.#published)
				next.set(pluginNodeIndexKey(ctx.pluginInfo.nodeAddress), members)
			}
			this.#prepared = next
		},
		publishCommit: () => {
			if (this.#prepared) {
				this.#published = this.#prepared
				this.#prepared = undefined
				this.#changed()
			}
		},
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
		return (this.#snapshot = Object.freeze({
			revision: this.#revision,
			descriptors: Object.freeze(descriptors),
		}))
	}

	async execute(
		{ node, name }: CommandTarget,
		input: unknown,
		context: HostCommandCall,
	): Promise<Result<unknown, CommandFailure>> {
		const address = parsePluginNodeAddress(node)
		const member = this.#published.get(pluginNodeIndexKey(address))?.get(name)
		if (member) return member.execute(input, context)
		return Result.err({
			code: 'COMMAND_NOT_FOUND',
			message: `No command ${name} on ${formatPluginNodeReference(address)}`,
		})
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
			if (published()) this.#changed()
			members.delete(name)
		}
		return { published, dispose }
	}

	#changed(): void {
		this.#revision++
		this.#snapshot = undefined
	}
}
