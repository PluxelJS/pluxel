import { serviceSharedPackages } from '@pluxel/services/sources'
import { hostVite, hostViteSingletons, type HostViteOptions } from '@pluxel/host-vite'
import { HOST_VITE_ENVIRONMENT } from '@pluxel/host-vite/internal'
import { perEnvironmentPlugin, type Plugin, type PluginOption } from 'vite'
import { serviceDevelopment } from './development/service-development'

/** Select official service identities; Core-owned native runtime binding belongs to Host Vite. */
export function serviceSingletons(): Plugin {
	return hostViteSingletons({ sharedPackages: serviceSharedPackages })
}

/** Official Host development composition; attaches resources only for installed services. */
export function vitePreset(options: HostViteOptions): PluginOption[] {
	return [
		serviceSingletons(),
		...serviceDevelopment(),
		...hostVite(options),
		// Collect author source for control declarations before adding runtime-only arguments.
		{
			...perEnvironmentPlugin('pluxel:database-migrations', async (environment) => {
				if (environment.name !== HOST_VITE_ENVIRONMENT) return false
				const { databaseMigrationsPlugin } =
					await import('@pluxel/rolldown/internal/database-migrations')
				return databaseMigrationsPlugin({ root: environment.config.root })
			}),
			enforce: 'pre',
		},
	]
}
