/** Admit caller inputs before asynchronous discovery, compilation or transport. */
export {
	listHosts,
	runScript,
	controlHmr,
	getScriptResult,
	cancelScript,
	syncControl,
} from './client/operations'
export {
	HostClientError,
	type HostCredentials,
	type LocalHostConnectionTarget,
	type RemoteHostConnectionTarget,
	type HostConnectionTarget,
	type HostInstance,
	type HostDiscovery,
	type ScriptRunResult,
	type ScriptRunOptions,
	type HmrControlOptions,
	type ScriptReceiptOptions,
	type ControlSyncOptions,
	type HostClientFailure,
} from './client/contracts'
export type { ControlSyncResult } from './client/materials'
export type { ScriptRunSnapshot } from '@pluxel/host/internal/agent/protocol'
