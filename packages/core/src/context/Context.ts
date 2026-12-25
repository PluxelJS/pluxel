import type { VaultConfig, VaultStorage } from '../vault/types'
import type { ZenFsConfig, FsPromises, FsRequirement } from '../fs/service'
import type { StateConfig, StateService } from '../state/types'
import type { Context as BaseContext, RootContext as BaseRootContext } from '@pluxel/context'
import type { ContextLogger } from '../logging/LoggerService'
import type { EffectsScope } from '../services/effects/EffectsService'
import type { RuntimeLogging } from '../logging/logging'
import type { LogTapeConfig } from '../logging/config'
import type { PluginNodeInfo } from '../plugins/runtime/PluginDefinitions'
import type { CoreExecutionConfig } from './plugin-execution'
import type { EventsService, EventsConfig } from '../services/events/EventsService'
import type { Wretch } from 'wretch'
import type { OutboundFetch, OutboundHttpConfig } from '../http/types'
import type { HostRuntime } from '../plugin-targets'
import type { PrebuildEntry, PrebuildReader } from '../internal/prebuild'

/** Plugin-facing Context. Service installation and construction remain Host-owned. */
export interface Context extends BaseContext<RootContext> {
	readonly parent?: Context
	readonly logger: ContextLogger
	readonly effects: EffectsScope
	readonly events: EventsService
	/** Platform target and catalog topology selected by the owning Host. */
	readonly runtime: HostRuntime
	/** Read a validated AOT prebuild artifact attached to this Host root, if present. */
	readonly prebuild: PrebuildReader
	readonly pluginInfo?: PluginNodeInfo
	readonly caller?: Context
}

/** Host root with root and shared service access. */
export interface RootContext extends Context, BaseRootContext<RootContext> {
	readonly parent?: Context
	/** Log policy, bounded stores and diagnostics; present only with logtape configuration. Core owns installation and shutdown. */
	readonly logging?: RuntimeLogging
}

/** Context owned by one running Plugin generation and shared by its Parts. */
export interface PluginContext extends Context {
	readonly pluginInfo: PluginNodeInfo
	readonly caller?: PluginContext
	/** Generation lifetime signal; aborts when this Plugin generation stops or closes admission. */
	readonly signal: AbortSignal
	/** Borrow the owning Plugin node's data directory. Rejects with ENOTSUP on a Host without files. */
	readonly fs: (requirement?: FsRequirement) => Promise<FsPromises>
	/** One managed native Store per Plugin generation, shared with its Parts. */
	readonly state: StateService
	/** Credentials isolated to the owning Plugin node; storage initializes on the first operation. */
	readonly vault: VaultStorage
	/** Native Wretch client using this generation's outbound Fetch. */
	readonly wretch: Wretch
	/** Fetch bound to the generation's lifetime and the Host's outbound configuration. */
	readonly fetch: OutboundFetch
}

/** Built-in facilities shared by direct Core and application Hosts. */
export interface CoreFacilitiesConfig {
	/** Omit to leave logging unmanaged. An empty declaration selects the Core preset. */
	logtape?: LogTapeConfig
	events?: EventsConfig
	/** Native ZenFS mounts shared by Plugin files and state. Omitted means an isolated InMemory root. */
	zenfs?: ZenFsConfig
	/** Snapshot policy for the document storage provided by this Host. */
	state?: StateConfig
	/** Credential backend and explicit deployment identity. Defaults to lazy encrypted storage. */
	vault?: VaultConfig
	/** Policy and terminal transport shared by all managed outbound clients in this Host. */
	http?: OutboundHttpConfig
}

/** Direct Core configuration. Application Hosts select execution through Host policy. */
export interface CoreHostConfig extends CoreFacilitiesConfig {
	name?: string
	runtime?: HostRuntime
	prebuild?: readonly PrebuildEntry[]
	execution?: CoreExecutionConfig
}
