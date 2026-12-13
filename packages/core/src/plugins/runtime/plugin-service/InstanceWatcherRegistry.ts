import type { BasePlugin } from '../../composition/BasePlugin'
import type { PluginToken } from '../../types'
import type { PluginNodeAddress, PluginNodeSlot } from '../identity'
import type { PluginGraph } from '../PluginDefinitions'

type InstanceWatcher = {
	id: PluginNodeAddress | PluginNodeSlot | PluginToken
	lastInstance: BasePlugin | undefined
	callback: (instance: BasePlugin | undefined) => void
}

export class InstanceWatcherRegistry {
	private readonly watchers = new Set<InstanceWatcher>()

	public constructor(
		private readonly resolveGraphKey: (
			graph: PluginGraph | undefined,
			id: PluginNodeAddress | PluginNodeSlot | PluginToken,
		) => PluginNodeSlot | undefined,
		private readonly getRunningRuntimeInstance: (
			id: PluginNodeSlot | undefined,
		) => BasePlugin | undefined,
		private readonly logError: (error: unknown) => void,
	) {}

	public watch(
		graph: PluginGraph | undefined,
		id: PluginNodeAddress,
		cb: (instance: BasePlugin | undefined) => void,
	): () => void
	public watch<T extends PluginToken>(
		graph: PluginGraph | undefined,
		id: T,
		cb: (instance: InstanceType<T> | undefined) => void,
	): () => void
	public watch(
		graph: PluginGraph | undefined,
		id: PluginNodeSlot,
		cb: (instance: BasePlugin | undefined) => void,
	): () => void
	public watch(
		graph: PluginGraph | undefined,
		id: PluginNodeAddress | PluginNodeSlot | PluginToken,
		cb: (instance: BasePlugin | undefined) => void,
	): () => void {
		const resolved = this.resolveGraphKey(graph, id)
		const entry: InstanceWatcher = {
			id,
			lastInstance: this.getRunningRuntimeInstance(resolved),
			callback: cb as unknown as (instance: BasePlugin | undefined) => void,
		}
		this.watchers.add(entry)

		try {
			entry.callback(entry.lastInstance)
		} catch (error) {
			this.logError(error)
		}

		return () => {
			this.watchers.delete(entry)
		}
	}

	public publish(graph: PluginGraph): void {
		// Defaults can move between two running instances with no availability change.
		// Resolving each watcher also respects unsubscriptions during another callback.
		for (const entry of this.watchers) {
			const key = this.resolveGraphKey(graph, entry.id)
			const instance = this.getRunningRuntimeInstance(key)
			if (instance === entry.lastInstance) continue
			entry.lastInstance = instance
			try {
				entry.callback(instance)
			} catch (error) {
				this.logError(error)
			}
		}
	}
}
