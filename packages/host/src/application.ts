import { declareApplication, type ApplicationDefinition } from './application-factory'
import type { HostEnvironmentVariables } from './environment'
import type { HostApplication, HostOptions } from './host'
import {
	plugin as nodePlugin,
	type HostDeclarations,
	type HostPluginDeclaration,
	type HostPluginTarget,
	type PortablePluginNodeOptionsFor,
} from './node-declarations'

export type ApplicationEnvironment = Readonly<{
	env: HostEnvironmentVariables
}>

export type HostStartInputs = Readonly<{
	env?: Readonly<Record<string, string | undefined>>
}>

export type PortableApplication<F = HostOptions['coreConfig']> = Omit<
	HostDeclarations<false>,
	'coreConfig'
> &
	Pick<HostApplication<ApplicationEnvironment>, 'prepare' | 'acceptStartup' | 'launch'> & {
		readonly coreConfig?: F
		readonly sources?: never
	}

/** A portable factory receives the deployment environment for this root. */
export type PortableApplicationFactory<F = HostOptions['coreConfig']> = (
	startup: ApplicationEnvironment,
) => PortableApplication<F> | Promise<PortableApplication<F>>

export const defineApplication: ApplicationDefinition<PortableApplicationFactory> =
	declareApplication

export {
	defineHostService,
	HostServicePlanError,
	installOwnerViewService,
	installRootService,
	installScopeService,
	type HostService,
	type HostServiceDependencies,
} from './services'
export { HostApplicationStartupError, type HostApplicationStartup } from './application-start'
export type { HostEnvironmentVariables } from './environment'
export {
	definePrebuild,
	type DefinePrebuildOptions,
	type HostCatalogMode,
	type HostRuntime,
	type HostTarget,
	type PrebuildEntry,
	type PrebuildKey,
} from '@pluxel/core'

export {
	fromEnv,
	inlineSecret,
	InputBindingError,
	type EnvInputFormat,
	type EnvOptions,
	type EnvValueRef,
	type SecretValueRef,
	type HostConfigDeclaration,
	type ConfigDeclarationInput,
	type PortablePluginNodeOptionsFor,
} from './bindings'
export type {
	HostPluginTarget,
	HostPluginDeclaration,
	HostPluginEntry,
	HostExternalPluginEntry,
	HostPluginNodeOptions,
	HostPluginForkOptions,
} from './node-declarations'
export const plugin: <T extends HostPluginTarget>(
	target: T,
	options?: PortablePluginNodeOptionsFor<NoInfer<T>>,
) => HostPluginDeclaration<T, false> = nodePlugin
