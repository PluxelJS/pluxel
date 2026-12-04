/** Admit caller inputs before asynchronous discovery, compilation or transport. */
export {
	listHosts,
	runScript,
	controlHmr,
	getScriptResult,
	cancelScript,
	syncPluginControl,
} from './client/operations'
export {
	HostClientError,
	type HostCredentials,
	type LocalHostTarget,
	type RemoteHostTarget,
	type HostTarget,
	type HostInstance,
	type HostDiscovery,
	type ScriptRunResult,
	type ScriptRunOptions,
	type HmrControlOptions,
	type ReceiptQueryOptions,
	type ControlSyncOptions,
	type HostClientFailure,
} from './client/contracts'
export type { ControlSyncResult } from './client/materials'
export type { ScriptRunSnapshot } from '@pluxel/host/internal/agent/protocol'
