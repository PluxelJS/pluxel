import { BasePlugin, Plugin, type PluginInit } from '@pluxel/core'
import * as v from 'valibot'

const schema = v.object({
	count: v.optional(v.number(), 2),
})

@Plugin()
export class DeliveryCounter extends BasePlugin {
	static readonly forkable = true
	declare static readonly $spec: typeof schema
	readonly config = this.$use.config(schema)
	count = 2
	init(init: PluginInit) {
		init.onConfigUpdate(this.config, ({ desired }) => {
			this.count = desired.count
		})
	}
	add(delta: number): number {
		return (this.count += delta)
	}
	async addAsync(delta: number, signal: AbortSignal): Promise<number> {
		signal.throwIfAborted()
		await Promise.resolve()
		return this.add(delta)
	}
}
