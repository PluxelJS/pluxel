import type { HostRuntime } from '@pluxel/core'
import type { HostStartInputs, PortableApplicationFactory } from './application'
import { startEmbeddedApplication } from './embedded-application'
import { snapshotZenFsCoreFacilitiesConfig } from '@pluxel/core/internal/zenfs'
import { createHostFromOptions, type HostOptions, type PluginHost } from './host'

export type EmbeddedHostOptions = HostOptions<false>

const EMBEDDED_RUNTIME: HostRuntime = Object.freeze({ target: 'embedded', catalog: 'fixed' })

/** Prepare an application-owned Host with ZenFS and the host environment’s Fetch transport. */
export function createEmbeddedHost(options: EmbeddedHostOptions): Promise<PluginHost> {
	return createHostFromOptions(
		options,
		snapshotZenFsCoreFacilitiesConfig,
		undefined,
		EMBEDDED_RUNTIME,
	)
}

/** Start and accept an isolated root from reusable declarations. The caller owns its lifetime. */
export function startEmbeddedHost(
	application: PortableApplicationFactory<EmbeddedHostOptions['coreConfig']>,
	input?: HostStartInputs,
): Promise<PluginHost> {
	return startEmbeddedApplication(application, snapshotZenFsCoreFacilitiesConfig, input)
}

export * from './shared-exports'

export {
	defineApplication,
	plugin,
	type ApplicationEnvironment,
	type PortableApplication,
	type PortableApplicationFactory,
} from './application'
