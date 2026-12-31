import type { StandardSchemaV1 } from '@standard-schema/spec'
import type { PluginNodeTarget } from '../internal/plugin-target'
import type { PluginNodeAddress } from '../plugins/runtime/identity'
import type { Store } from '../store'

/** A managed Store takes an initial JSON value, never a lazy initializer. */
export type StateInitial<T> = T extends
	| ((...args: never[]) => unknown)
	| undefined
	| symbol
	| bigint
	? never
	: T

export type OpenStateOptions<TSchema extends StandardSchemaV1 = StandardSchemaV1> = Readonly<{
	/** Require a Host backend declared to retain snapshots across reopen when `true`. */
	durable?: boolean
	/** Synchronous Standard Schema for the initial value, updates and restored snapshots. */
	schema?: TSchema
	/** Abort waiting for open/restore before this caller receives the Store handle. */
	signal?: AbortSignal
}>

export type FlushStateOptions = Readonly<{
	/** Abort waiting for persistence of the latest revision. Does not cancel an already-started write. */
	signal?: AbortSignal
}>

/** A Plugin generation's single native Store. Parts and dependency views share this handle. */
export interface StateService {
	/**
	 * Restore the Store before use. Adopt the initial value only when the snapshot is absent.
	 * Import Store, batch and createStore from '@pluxel/core/store'.
	 */
	open<T>(initial: StateInitial<T>, options?: OpenStateOptions<never>): Promise<Store<T>>
	/**
	 * Validate with a synchronous Standard Schema. Its output must also be valid persisted input.
	 * Import Store, batch and createStore from '@pluxel/core/store'.
	 */
	open<TSchema extends StandardSchemaV1>(
		initial: StateInitial<StandardSchemaV1.InferInput<TSchema>>,
		options: OpenStateOptions<TSchema> & { readonly schema: TSchema },
	): Promise<Store<StandardSchemaV1.InferOutput<TSchema>>>
	/** Wait for persistence of the latest revision at this call. Reject with StateError('not_open') before open. */
	flush(options?: FlushStateOptions): Promise<void>
}

export type StateIdentity = Readonly<{ kind: 'plugin'; node: PluginNodeAddress }>

export type StateStatus = Readonly<{
	identity: StateIdentity
	phase: 'opening' | 'initializing' | 'active' | 'faulted' | 'closed'
	revision: number
	savedRevision: number
	pendingRevision: number | undefined
	/** A save failure may have committed before the backend reported failure. */
	outcome: 'confirmed' | 'unknown'
	error?: unknown
}>

/** Host-only diagnostics and persistence control. */
export interface StateHostService {
	status(): readonly StateStatus[]
	/** Stop the Plugin first. Retry the retained snapshot or discard it and inspect the backing. */
	recover(node: PluginNodeTarget, action: 'retry' | 'discard'): Promise<void>
	/** Drain active dirty writers. Each writer retains its own persistence failure. */
	flushPending(): Promise<void>
}

/** Host policy for managed state. */
export type StateConfig = Readonly<{
	/** Maximum UTF-8 bytes per complete envelope, including identity. @defaultValue 8388608 */
	maxSnapshotBytes?: number
}>
