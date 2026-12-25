import { defineHostApplication } from '@pluxel/host'
import { Consumer, Provider } from '@pluxel-example/host-targets-plugins/control'
import { runDemo } from './demo'
import { demoConfig, nodeFetch, nodeSource } from './demo-config'

export default defineHostApplication((startup) => {
	const { config, coreConfig } = demoConfig(nodeSource, startup.env.GREETING_NAME, nodeFetch)
	return {
		sources: [{ file: './plugins/src/index.ts' }],
		externalPlugins: [
			{ target: Provider, config },
			{ target: Consumer, autoStart: true },
		],
		coreConfig,
		prepare({ host }) {
			const serve = startup.bindings.serve
			if (typeof serve !== 'function') throw new TypeError('The Node demo endpoint is required')
			host.ctx.effects.defer(
				serve((signal: AbortSignal) =>
					runDemo(host, { consumer: Consumer, target: 'node', signal }),
				),
			)
		},
	}
})
