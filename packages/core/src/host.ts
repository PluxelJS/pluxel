/** Host and service composition. Resource acquisition belongs to Host preparation, not plan compilation. */
export {
	SERVICE_ACCESS,
	getServiceInstallationDefinition,
	type ServiceAccess,
	type ServiceAccessOf,
	type ServiceDefinition,
	type ServiceRef,
	type ServiceClass,
	type ServiceInstallation,
	type RootServiceInstallation,
	type ScopeServiceInstallation,
	type OwnerViewServiceInstallation,
	type ContextHost,
	type ContextOf,
	type RootContextOf,
} from '@pluxel/context'
export {
	createCoreContextHost,
	snapshotCoreFacilitiesConfig,
	type CoreContextHostConfig,
} from './context/zenfs-plan'
export type { PreparedCoreFacilities } from './context/core-facilities'
export { prepareCoreContext } from './context/core-logging'
export type { Context, RootContext, CoreFacilitiesConfig, CoreHostConfig } from './context/Context'
export type { CoreExecutionConfig } from './context/plugin-execution'

export {
	installOwnerViewService,
	installRootService,
	installScopeService,
} from './services/installation'
export { clearOutboundHttpNode, requireOutboundHttp } from './http/host'
export type { OutboundHttpManagement } from './http/runtime'
export type {
	HostDocumentProvider,
	HostDocumentStorage,
	HostPersistenceRetention,
} from './storage/documents'

export type {
	ManagedOutboundHttpSnapshot,
	OutboundHttpActivity,
	OutboundHttpEffectiveSettings,
	OutboundHttpLimits,
	OutboundHttpConfig,
	OutboundHttpRecords,
	OutboundHttpSettings,
	OutboundHttpSnapshot,
} from './http/types'

export type {
	CorePluginLifecycleHooks,
	CorePluginLifecycleOperation,
	CoreGenerationFinalization,
	CoreGenerationSettlement,
	CoreGenerationRejection,
	CoreCommitPublication,
} from './plugins/runtime/plugin-service/HostLifecycle'
export { getContextLoggerRootId } from './logging/LoggerService'
