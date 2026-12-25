import { BasePlugin, Plugin, type PluginInit } from '@pluxel/core'
import * as v from 'valibot'

const schema = v.object({
	count: v.optional(v.number(), 2),
})
@Plugin()
export class ScriptCounter extends BasePlugin {
	declare static readonly $spec: typeof schema
	readonly config = this.$use.config(schema)
	count = 2
	override init(setup: PluginInit) {
		setup.onConfigUpdate(this.config, ({ desired }) => {
			this.count = desired.count
		})
	}
	add(delta: number): number {
		return (this.count += delta)
	}
}
