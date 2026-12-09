import { declareApplication, type ApplicationDefinition } from './application-factory'
import type { HostApplication, HostOptions } from './host'
import type { PluginConstructor } from '@pluxel/core'
import {
	plugin as nodePlugin,
	type HostDeclarations,
	type HostPluginDeclaration,
	type PortablePluginNodeOptionsFor,
} from './node-declarations'

export type ApplicationEnvironment = Readonly<{
	env: Readonly<Record<string, string | undefined>>
}>

type EmbeddedDeclaration<F, AllowFile extends boolean> = Omit<
	HostDeclarations<AllowFile>,
	'coreConfig'
> &
	Pick<HostApplication<ApplicationEnvironment>, 'prepare' | 'acceptStartup' | 'launch'> & {
		readonly coreConfig?: F
		readonly sources?: never
	}

/** @internal The Node entry can start the same factory shape with file bindings enabled. */
export type EmbeddedApplication<F, AllowFile extends boolean> = (
	startup: ApplicationEnvironment,
) => EmbeddedDeclaration<F, AllowFile> | Promise<EmbeddedDeclaration<F, AllowFile>>

export type PortableApplication<F = HostOptions['coreConfig']> = EmbeddedApplication<F, false>

/** A portable factory receives the deployment environment for this root. */
export const defineHostApplication: ApplicationDefinition<PortableApplication> = declareApplication

export { defineHostService, type HostService, type HostServiceDependencies } from './services'
export {
	installOwnerViewService,
	installRootService,
	installScopeService,
} from '@pluxel/core/internal'
export { HostApplicationStartupError } from './application-start'

export { fromEnv, fromSecret, InputBindingError } from './bindings'
export const plugin: <P extends PluginConstructor>(
	target: P,
	options?: PortablePluginNodeOptionsFor<NoInfer<P>>,
) => HostPluginDeclaration<P, false> = nodePlugin
