import { CONFIG_SCHEMA } from '@pluxel/core/toolchain'
import { BasePlugin, Plugin } from '@pluxel/core'
import * as v from 'valibot'

const MessageConfig = v.object({
	message: v.optional(v.string(), 'ready'),
})

@Plugin()
export class {{className}}Plugin extends BasePlugin {
	declare static readonly [CONFIG_SCHEMA]: typeof MessageConfig
	private readonly config = this.configs.use(MessageConfig)

	message(): string {
		return this.config.message
	}

	protected override init(): void {
		this.ctx.logger.info('{{className}}Plugin ready', { message: this.config.message })
	}
}
