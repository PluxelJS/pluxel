import { pluginNodeIndexKey } from '../plugins/runtime/identity'
import { resolvePluginNodeAddress, type PluginNodeTarget } from '../internal/plugin-target'
import type { Context, PluginContext, RootContext } from '../context/Context'
import type {
	CoreStorage,
	CoreDocumentStorage,
	HostPersistenceRetention,
} from '../storage/documents'
import { pluginNodePhysicalKey } from '../internal/plugin-address'
import { StateError } from './error'
import { StoreWriter, runOperation } from './writer'
import type { StateHostService, StateIdentity, StateService, StateStatus } from './types'

export class StateRuntime implements StateHostService {
	private readonly owners = new WeakMap<Context, StoreWriter>()
	private readonly writers = new Map<string, StoreWriter>()
	private readonly nodeBacking: CoreDocumentStorage
	private readonly retention: HostPersistenceRetention
	private closed = false

	constructor(
		private readonly root: RootContext,
		storage: CoreStorage,
		private readonly maxBytes: number,
		private readonly published: WeakSet<Context>,
	) {
		const directory = 'services/state/nodes'
		this.nodeBacking = storage.documents.open(directory, maxBytes)
		this.retention = storage.documents.retention(directory)
		root.effects.defer(() => this.close(), { tag: 'State', phase: 'final' })
	}

	preparePublication(started: readonly PluginContext[]): void {
		for (const ctx of started) this.owners.get(ctx)?.preparePublication()
	}

	publish(ctx: PluginContext): void {
		this.owners.get(ctx)?.publish()
	}

	forOwner(ctx: Context): StateService {
		if (!ctx.pluginInfo) throw new TypeError('[core.state] A Plugin generation is required.')
		let writer = this.owners.get(ctx)
		if (!writer) {
			const node = ctx.pluginInfo.nodeAddress
			const key = pluginNodeIndexKey(node)
			writer = new StoreWriter(
				ctx as PluginContext,
				this.nodeBacking,
				this.retention,
				`${pluginNodePhysicalKey(node)}.json`,
				this.maxBytes,
				() => {
					this.assertOpen({ kind: 'plugin', node })
					const current = this.writers.get(key)
					if (current && current !== writer)
						throw new StateError(
							'writer_blocked',
							'Another generation still owns this node, or its failed handover needs explicit recovery.',
							{ kind: 'plugin', node },
						)
					this.writers.set(key, writer!)
				},
				() => {
					if (this.writers.get(key) === writer) this.writers.delete(key)
				},
			)
			this.owners.set(ctx, writer)
			if (this.published.has(ctx)) writer.publish()
		}
		return writer
	}

	status(): readonly StateStatus[] {
		return [...this.writers.values()].map((writer) => writer.status())
	}

	async flushPending(): Promise<void> {
		await runOperation(this.root, async () => {
			this.assertOpen()
			await Promise.allSettled([...this.writers.values()].map((writer) => writer.flushPending()))
		})
	}

	recover(target: PluginNodeTarget, action: 'retry' | 'discard'): Promise<void> {
		if (action !== 'retry' && action !== 'discard')
			return Promise.reject(new TypeError('[core.state] recovery action must be retry or discard'))
		const node = resolvePluginNodeAddress(target)
		const identity: StateIdentity = Object.freeze({ kind: 'plugin', node })
		return runOperation(this.root, async () => {
			this.assertOpen(identity)
			const writer = this.writers.get(pluginNodeIndexKey(node))
			if (!writer)
				throw new StateError('not_open', 'No retained writer exists for this node.', identity)
			await writer.recover(action)
		})
	}

	private close(): void {
		this.closed = true
	}

	private assertOpen(identity?: StateIdentity): void {
		if (this.closed) throw new StateError('closed', 'Host state service is closed.', identity)
	}
}
