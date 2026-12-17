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
}>

export type ScriptControlResponse<T> =
	| Readonly<{ ok: true; value: T }>
	| Readonly<{ ok: false; error: ScriptFailure }>

export type ScriptControlCallOptions = Readonly<{
	signal?: AbortSignal
}>

export type ScriptControlResultOptions = Readonly<{
	waitMs?: number
	signal?: AbortSignal
}>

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
	describe(options?: ScriptControlCallOptions): Promise<ScriptTargetDescription>
	submit(input: ScriptSubmission, options?: ScriptControlCallOptions): Promise<ScriptRunSnapshot>
	/** Wait up to waitMs (0..1000) for settlement; omission reads immediately. */
	result(runId: string, options?: ScriptControlResultOptions): Promise<ScriptRunSnapshot>
	cancel(runId: string, options?: ScriptControlCallOptions): Promise<ScriptRunSnapshot>
	control(
		input: ScriptControlSubmission,
		options?: ScriptControlCallOptions,
	): Promise<ScriptRunSnapshot>
	materials(
		input?: PluginControlManifestRequest,
		options?: ScriptControlCallOptions,
	): Promise<PluginControlManifestIndex>
	materialFile(
		input: PluginControlFileRequest,
		options?: ScriptControlCallOptions,
	): Promise<PluginControlFileChunk>
}
