import { BasePlugin, Plugin, type PluginInit } from '@pluxel/core'

const schema = {
	'~standard': {
		version: 1 as const,
		vendor: 'script-transport-test',
		types: undefined as { input: Record<string, unknown>; output: { count: number } } | undefined,
		validate(input: unknown) {
			const count = (input as { count?: unknown })?.count ?? 2
			return typeof count === 'number'
				? { value: { count } }
				: { issues: [{ message: 'Expected number' }] }
		},
	},
}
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
