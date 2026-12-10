import type { HostStartInputs, PortableApplication } from './application'
import { startEmbeddedApplication } from './embedded-application'
import type { CoreFacilitiesConfig } from '@pluxel/core'
import { snapshotZenFsCoreFacilitiesConfig } from '@pluxel/core/internal/zenfs'
import { createHostFromOptions, type HostOptions, type PluginHost } from './host'

export type EmbeddedHostOptions = Omit<HostOptions<false>, 'coreConfig'> &
	Readonly<{
		coreConfig?: Omit<CoreFacilitiesConfig, 'http'> &
			Readonly<{
				http?: CoreFacilitiesConfig['http'] &
					Readonly<{ proxyUrl?: null; allowProxyChanges?: false }>
			}>
	}>

/** Prepare an application-owned Host with ZenFS and the host environment’s Fetch transport. */
export function createEmbeddedHost(options: EmbeddedHostOptions): Promise<PluginHost> {
	return createHostFromOptions(options, snapshotZenFsCoreFacilitiesConfig)
}

/** Start and accept an isolated root from reusable declarations. The caller owns its lifetime. */
export function startEmbeddedHost(
	application: PortableApplication<EmbeddedHostOptions['coreConfig']>,
	input?: HostStartInputs,
): Promise<PluginHost> {
	return startEmbeddedApplication(application, snapshotZenFsCoreFacilitiesConfig, input)
}

export type { PluginHost } from './host'
export { defineHostService, type HostService, type HostServiceDependencies } from './services'
export type { PluginApplyReport } from './coordinator'
export type { HostPluginStatusOverview, HostPluginStatusSnapshot } from './status'
export type {
	HostConfigState,
	HostConfigReloadOptions,
	HostConfigReloadResult,
	HostPendingDeployment,
	HostPluginConfigResult,
} from './config'
export type { HostConfigInputSnapshot, HostPluginConfig } from './config'
export type { HostConfigOptions, ConfigInputPatch } from './config-records'
export type { HostPolicyOptions, HostPolicyInput, HostPolicyValues } from './policy'
export type { HostPolicy, HostPolicyResult } from './policy-management'
export type { HostInputMode } from './input-mode'
export type { HostPersistenceResult, HostPersistenceRetention } from './persistence'
export type { HostDocumentStorage } from '@pluxel/core/host'
export type { HostDocumentOptions } from './document-storage'

export {
	definePortableApplication,
	portablePlugin,
	type PortableApplication,
	type HostStartInputs,
} from './application'
export { fromEnv, fromSecret, InputBindingError } from './bindings'
