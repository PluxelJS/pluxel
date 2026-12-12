import type { Plugin, PluginOption } from 'vite'
import type { Context } from '@pluxel/core'
import { HOST_VITE_ENVIRONMENT } from '@pluxel/host-vite/internal'
import type { HostVitePluginApi } from '@pluxel/host-vite'
import {
	hasInstalledElysiaRuntime,
	hasInstalledWorkbenchHost,
	resolveOptionalNodeModuleHost,
} from '@pluxel/services/internal'

/** Only attach development resources for services already installed by the application. */
export function serviceDevelopment(): PluginOption[] {
	const attachment = (
		isInstalled: (ctx: Context) => boolean,
		explicitName: string,
		load: () => Promise<Plugin<HostVitePluginApi>>,
	): Plugin<HostVitePluginApi> => ({
		name: `${explicitName}:automatic`,
		apply: 'serve',
		api: {
			pluxelHost: {
				async attach(input) {
					if (!isInstalled(input.host.ctx)) return
					if (input.server.config.plugins.some((plugin) => plugin.name === explicitName)) return
					const plugin = await load()
					return plugin.api!.pluxelHost.attach(input)
				},
			},
		},
	})
	let http: Plugin<HostVitePluginApi> | undefined
	return [
		attachment(
			(ctx) => resolveOptionalNodeModuleHost(ctx) !== undefined,
			'pluxel:node-artifacts',
			async () => {
				const { nodeArtifacts } = await import('./node')
				return nodeArtifacts()
			},
		),
		attachment(hasInstalledWorkbenchHost, 'pluxel:workbench-artifacts', async () => {
			const { workbenchArtifacts } = await import('@pluxel/workbench/vite')
			return workbenchArtifacts()
		}),
		attachment(hasInstalledElysiaRuntime, 'pluxel:elysia', async () => {
			if (!http) {
				const { elysiaViteServer } = await import('./elysia')
				http = elysiaViteServer()
			}
			return http
		}),
		{
			name: 'pluxel:service-development',
			apply: 'serve',
			applyToEnvironment(environment) {
				return environment.name === HOST_VITE_ENVIRONMENT
			},
			async closeBundle(...args) {
				// The listener attachment survives Host replacement, and belongs to Vite.
				const hook = http?.closeBundle
				if (typeof hook === 'function') await hook.apply(this, args)
				else await hook?.handler.apply(this, args)
			},
		},
	]
}
