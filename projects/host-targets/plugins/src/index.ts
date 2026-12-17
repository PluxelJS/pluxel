import { BasePlugin, Plugin, PLUXEL_SPEC } from '@pluxel/core'
import * as v from 'valibot'

const ProviderConfig = v.object({
	source: v.pipe(v.string(), v.url()),
	name: v.optional(v.string(), 'Pluxel'),
})
const SourcePayload = v.object({ source: v.string() })

export type Greeting = {
	message: string
	source: string
	visits: number
	generation: string
}

@Plugin()
export class Provider extends BasePlugin {
	static readonly [PLUXEL_SPEC] = { config: ProviderConfig }
	private readonly config = this.$use.config(ProviderConfig)
	private readonly generation = crypto.randomUUID()

	async greet(signal?: AbortSignal): Promise<Greeting> {
		const response = await this.ctx.fetch(this.config.source, { signal })
		if (!response.ok) {
			await response.body?.cancel()
			throw new Error(`Greeting source returned ${response.status}`)
		}
		const { source } = v.parse(SourcePayload, await response.json())
		const store = await this.ctx.state.open({ visits: 0 })
		const visits = store.state.visits + 1
		store.setState(() => ({ visits }))
		await this.ctx.state.flush()
		return { message: `Hello, ${this.config.name}!`, source, visits, generation: this.generation }
	}
}

@Plugin()
export class Consumer extends BasePlugin {
	constructor(private readonly provider: Provider) {
		super()
	}

	greet(signal?: AbortSignal) {
		return this.provider.greet(signal)
	}
}
