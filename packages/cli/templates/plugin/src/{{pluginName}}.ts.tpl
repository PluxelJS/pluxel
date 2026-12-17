import { BasePlugin, Plugin, PLUXEL_SPEC } from '@pluxel/core'
import * as v from 'valibot'

const MessageConfig = v.object({
	message: v.optional(v.string(), 'ready'),
})

@Plugin()
export class {{className}}Plugin extends BasePlugin {
	static readonly [PLUXEL_SPEC] = { config: MessageConfig }
	private readonly config = this.$use.config(MessageConfig)

	message(): string {
		return this.config.message
	}

	protected override init(): void {
		this.ctx.logger.info('{{className}}Plugin ready', { message: this.config.message })
	}
}
