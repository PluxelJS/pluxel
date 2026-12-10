import type { RpcTarget } from 'capnweb'
import type {
	SCRIPT_PROTOCOL,
	ScriptControlSubmission,
	ScriptFailure,
	ScriptRunSnapshot,
	ScriptSubmission,
} from './agent/protocol'
import type {
	PluginControlFileChunk,
	PluginControlFileRequest,
	PluginControlManifestIndex,
	PluginControlManifestRequest,
} from './agent/materials'

export type {
	PluginControlFileChunk,
	PluginControlFileRequest,
	PluginControlManifestIndex,
	PluginControlManifestRequest,
}
export type { ScriptControlSubmission, ScriptFailure, ScriptRunSnapshot, ScriptSubmission }

export type ScriptTargetDescription = Readonly<{
	protocol: typeof SCRIPT_PROTOCOL
	instanceId: string
	codeKinds: readonly ('project' | 'artifact')[]
	[key: string]: unknown
}>

export type ScriptControlResponse<T> =
	| Readonly<{ ok: true; value: T }>
	| Readonly<{ ok: false; error: ScriptFailure }>

/** The same target is carried by local sockets and authenticated runtime sessions. */
export interface ScriptControlTarget extends RpcTarget {
	describe(input: unknown): Promise<ScriptControlResponse<ScriptTargetDescription>>
	submit(input: unknown): Promise<ScriptControlResponse<ScriptRunSnapshot>>
	result(input: unknown): Promise<ScriptControlResponse<ScriptRunSnapshot>>
	cancel(input: unknown): Promise<ScriptControlResponse<ScriptRunSnapshot>>
	control(input: unknown): Promise<ScriptControlResponse<ScriptRunSnapshot>>
	materials(input: unknown): Promise<ScriptControlResponse<PluginControlManifestIndex>>
	materialFile(input: unknown): Promise<ScriptControlResponse<PluginControlFileChunk>>
}

export interface ScriptControlClient extends Disposable {
	describe(): Promise<ScriptTargetDescription>
	submit(input: ScriptSubmission): Promise<ScriptRunSnapshot>
	/** Wait up to waitMs (0..1000) for settlement; omission reads immediately. */
	result(runId: string, waitMs?: number): Promise<ScriptRunSnapshot>
	cancel(runId: string): Promise<ScriptRunSnapshot>
	control(input: ScriptControlSubmission): Promise<ScriptRunSnapshot>
	materials(input?: PluginControlManifestRequest): Promise<PluginControlManifestIndex>
	materialFile(input: PluginControlFileRequest): Promise<PluginControlFileChunk>
}
