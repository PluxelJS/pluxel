// Advanced: read this when:
// - 你需要同一个插件的多个运行实例
// - 你要看 consumer 如何依赖某个 fork

import { BasePlugin, formatPluginNodeReference, Plugin, PLUXEL_SPEC } from '@pluxel/core'

@Plugin()
export class DemoWorker extends BasePlugin {
	static readonly [PLUXEL_SPEC] = { forkable: true } as const
	override init(): void {
		this.ctx.logger.info('ready', {
			address: formatPluginNodeReference(this.ctx.pluginInfo.nodeAddress),
		})
	}

	work(input: string): string {
		return `[${formatPluginNodeReference(this.ctx.pluginInfo.nodeAddress)}] ${input}`
	}
}

@Plugin()
export class DemoWorkerConsumer extends BasePlugin {
	constructor(private readonly worker: DemoWorker) {
		super()
	}

	override init(): void {
		this.ctx.logger.info('worker result', {
			consumer: formatPluginNodeReference(this.ctx.pluginInfo.nodeAddress),
			worker: formatPluginNodeReference(this.worker.ctx.pluginInfo.nodeAddress),
			out: this.worker.work('hello fork'),
		})
	}
}
