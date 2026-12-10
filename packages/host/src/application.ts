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

export type HostStartInputs = Readonly<{
	env?: ApplicationEnvironment['env']
}>

export type PortableApplicationDeclaration<F = HostOptions['coreConfig']> = Omit<
	HostDeclarations<false>,
	'coreConfig'
> &
	Pick<HostApplication<ApplicationEnvironment>, 'prepare' | 'acceptStartup' | 'launch'> & {
		readonly coreConfig?: F
		readonly sources?: never
	}

/** A portable factory receives the deployment environment for this root. */
export type PortableApplication<F = HostOptions['coreConfig']> = (
	startup: ApplicationEnvironment,
) => PortableApplicationDeclaration<F> | Promise<PortableApplicationDeclaration<F>>

export const definePortableApplication: ApplicationDefinition<PortableApplication> =
	declareApplication

export { defineHostService, type HostService, type HostServiceDependencies } from './services'
export {
	installOwnerViewService,
	installRootService,
	installScopeService,
} from '@pluxel/core/internal'
export { HostApplicationStartupError } from './application-start'

export { fromEnv, fromSecret, InputBindingError } from './bindings'
export const portablePlugin: <P extends PluginConstructor>(
	target: P,
	options?: PortablePluginNodeOptionsFor<NoInfer<P>>,
) => HostPluginDeclaration<P, false> = nodePlugin
