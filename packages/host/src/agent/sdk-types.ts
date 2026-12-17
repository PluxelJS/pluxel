import type {
	PluginConfigChange,
	PluginConstructor,
	PluginDefaultNodeAddress,
	PluginForkNodeAddress,
	PluginNodeAddress,
	PluginNodeTarget,
	PluginContext,
	PluginSourceForkTarget,
	RootContext,
} from '@pluxel/core'
import type {
	IsErasedPluginConstructor,
	PluginSpecConfigInput,
	PluginSpecConfigOutput,
} from '@pluxel/core/internal'
import type {
	AnyPluginControlForkTarget,
	AnyPluginDescriptor,
	PluginControlForkTarget,
	PluginControlInstance,
	PluginControlTargetBase,
	PluginDescriptor,
} from '@pluxel/core/internal/control-reference'
import type { LogCursor, LogReadOptions, LogStreamMeta } from '@pluxel/core/logging'
import type { VaultOperationOptions, VaultProvisionChange } from '@pluxel/core/vault'
import type { HostConfigReloadOptions, HostConfigState, HostPendingDeployment } from '../config'
import type { HostOperationOptions } from '../coordinator'
import type { DeploymentReloadSnapshot, PluginApplyReportSnapshot } from '../apply-report'
import type { HostPluginStatusSnapshot } from '../status'
import type { HostPolicyPatch, HostPolicyResetTargetInput } from '../policy'
import type { RuntimeUpdateSnapshot } from '../execution'
import type { ScriptConfigSnapshot, ScriptPolicySnapshot, ScriptLogSnapshot } from './sdk-outcomes'
import type { ScriptPluginListOptions, ScriptPluginSnapshot } from './discovery'
export type {
	ScriptPluginListOptions,
	ScriptPluginSnapshot,
	ScriptPluginListError,
} from './discovery'

/** All node targets accepted by `sdk.plugin(target)`: source class/fork, `/control` descriptor/fork, or pure address. */
export type PluginControlTarget = PluginNodeTarget

/** Explicit input and cooperative cancellation for one script invocation. */
export type ScriptContext = Readonly<{
	id: string
	/** Untrusted portable input; validate it for the task before use. */
	input: unknown
	signal: AbortSignal
}>

/** Return JSON or a shared Better Result; a domain Err remains a successful script execution. */
export type Script = (sdk: ScriptSdk, run: ScriptContext) => unknown | Promise<unknown>

export type ScriptLogWaitOptions = LogReadOptions &
	Readonly<{ timeoutMs: number; signal?: AbortSignal }>

/**
 * Configuration for one selected Plugin node. Methods capture their target and can
 * be destructured without binding `this`. Await business calls before using them.
 * Control failures throw ScriptError with domain details; invalid arguments and unknown defects retain their original errors.
 */
export interface ScriptPluginConfig<
	I = Readonly<Record<string, unknown>>,
	O extends object = Readonly<Record<string, unknown>>,
> {
	/** Includes raw input, sources, revision and desired/applied configuration facts. */
	readonly get: (options?: Pick<HostOperationOptions, 'signal'>) => Promise<ScriptConfigSnapshot<O>>
	/** Preview validation; application still describes the currently adopted configuration. */
	readonly validate: (
		change: PluginConfigChange<I>,
		options?: HostOperationOptions,
	) => Promise<ScriptConfigSnapshot<O>>
	/**
	 * Save managed input and report its adoption. Use expectedManagedRevision for CAS;
	 * inspect the domain result and application report before continuing.
	 */
	readonly patch: (
		change: PluginConfigChange<I>,
		options?: HostOperationOptions,
	) => Promise<ScriptConfigSnapshot<O>>
	readonly apply: (
		expectedDesiredRevision: number,
		options?: Pick<HostOperationOptions, 'signal'>,
	) => Promise<ScriptConfigSnapshot<O>>
	/** Omitted paths reset all managed input; an empty list changes nothing. */
	readonly reset: (
		paths?: readonly (readonly string[])[],
		options?: HostOperationOptions,
	) => Promise<ScriptConfigSnapshot<O>>
}

type RawConfig = Readonly<Record<string, unknown>>

type PluginTargetAddress<T extends PluginControlTarget> = T extends
	| PluginConstructor
	| AnyPluginDescriptor
	| PluginDefaultNodeAddress
	? PluginDefaultNodeAddress
	: T extends PluginSourceForkTarget | AnyPluginControlForkTarget | PluginForkNodeAddress
		? PluginForkNodeAddress
		: PluginNodeAddress

type SourceConstructorOf<T> = T extends PluginConstructor
	? T
	: T extends PluginSourceForkTarget<infer P>
		? P
		: never

type TargetDescriptor<T extends PluginControlTarget> = T extends unknown
	? [SourceConstructorOf<T>] extends [never]
		? T extends PluginDescriptor<infer I, infer O, infer S, boolean>
			? [I] extends [never]
				? Readonly<{
						kind: 'control'
						instance: S
						configKind: 'none'
						input: never
						output: never
					}>
				: Readonly<{
						kind: 'control'
						instance: S
						configKind: 'typed'
						input: I
						output: O
					}>
			: T extends PluginControlForkTarget<infer I, infer O, infer S>
				? [I] extends [never]
					? Readonly<{
							kind: 'control'
							instance: S
							configKind: 'none'
							input: never
							output: never
						}>
					: Readonly<{
							kind: 'control'
							instance: S
							configKind: 'typed'
							input: I
							output: O
						}>
				: T extends PluginControlTargetBase
					? Readonly<{
							kind: 'control'
							instance: PluginControlInstance<T>
							configKind: 'none'
							input: never
							output: never
						}>
					: Readonly<{
							kind: 'address'
							instance: never
							configKind: 'dynamic'
							input: RawConfig
							output: RawConfig
						}>
		: SourceConstructorOf<T> extends infer P extends PluginConstructor
			? IsErasedPluginConstructor<P> extends true
				? Readonly<{
						kind: 'source'
						instance: InstanceType<P>
						configKind: 'dynamic'
						input: RawConfig
						output: RawConfig
					}>
				: [PluginSpecConfigInput<P>] extends [never]
					? Readonly<{
							kind: 'source'
							instance: InstanceType<P>
							configKind: 'none'
							input: never
							output: never
						}>
					: Readonly<{
							kind: 'source'
							instance: InstanceType<P>
							configKind: 'typed'
							input: PluginSpecConfigInput<P>
							output: PluginSpecConfigOutput<P> extends object
								? PluginSpecConfigOutput<P>
								: RawConfig
						}>
			: never
	: never

type SingleTypedConfig<
	D extends Readonly<{ input: unknown; output: object }>,
	Pair = D extends unknown ? readonly [D['input'], D['output']] : never,
> = [
	D extends unknown ? ([Pair] extends [readonly [D['input'], D['output']]] ? true : false) : never,
] extends [true]
	? true
	: false

type TargetDescriptorShape =
	| Readonly<{
			kind: 'source' | 'control'
			instance: object
			configKind: 'none'
			input: never
			output: never
	  }>
	| Readonly<{
			kind: 'source' | 'control'
			instance: object
			configKind: 'typed'
			input: unknown
			output: object
	  }>
	| Readonly<{
			kind: 'source'
			instance: object
			configKind: 'dynamic'
			input: RawConfig
			output: RawConfig
	  }>
	| Readonly<{
			kind: 'address'
			instance: never
			configKind: 'dynamic'
			input: RawConfig
			output: RawConfig
	  }>

type InstancePart<D extends TargetDescriptorShape> = [Extract<D, { kind: 'address' }>] extends [
	never,
]
	? {
			/**
			 * Borrow the current generation without starting it. The { instance } envelope safely
			 * delivers Plugins with a business `then` member. Reacquire after restart; public members preserve the
			 * original class signatures, property mutability and JavaScript receiver behavior.
			 */
			readonly instance: (
				options?: Pick<HostOperationOptions, 'signal'>,
			) => Promise<Readonly<{ instance: D['instance'] }>>
		}
	: unknown

type ConfigPart<D extends TargetDescriptorShape> = [Extract<D, { configKind: 'none' }>] extends [
	never,
]
	? [D['configKind']] extends ['dynamic']
		? { readonly config: ScriptPluginConfig }
		: [D['configKind']] extends ['typed']
			? {
					/** Validated configuration for this target; an unresolved union permits reads only. */
					readonly config: SingleTypedConfig<Extract<D, { configKind: 'typed' }>> extends true
						? ScriptPluginConfig<
								Extract<D, { configKind: 'typed' }>['input'],
								Extract<D, { configKind: 'typed' }>['output']
							>
						: Pick<
								ScriptPluginConfig<
									Extract<D, { configKind: 'typed' }>['input'],
									Extract<D, { configKind: 'typed' }>['output']
								>,
								'get'
							>
				}
			: unknown
	: unknown

interface ScriptPluginOperations<T extends PluginControlTarget> {
	/** Pure canonical node address snapshot. Passing `ref.address` back to `sdk.plugin()` yields a plain discovery selection. */
	readonly address: PluginTargetAddress<T>
	/** Read current state, or null when this node is absent. */
	readonly status: (
		options?: Pick<HostOperationOptions, 'signal'>,
	) => Promise<HostPluginStatusSnapshot | null>
	/** Borrow the current running generation; reacquire after restart or replacement. */
	readonly context: (options?: Pick<HostOperationOptions, 'signal'>) => Promise<PluginContext>
	/** Start this node and return the actual lifecycle report. */
	readonly start: (
		options?: Pick<HostOperationOptions, 'signal'>,
	) => Promise<PluginApplyReportSnapshot>
	/** Stop this node after draining accepted generation work. */
	readonly stop: (
		options?: Pick<HostOperationOptions, 'signal'>,
	) => Promise<PluginApplyReportSnapshot>
	/** Restart this node; previously borrowed business instance views become stale. */
	readonly restart: (
		options?: Pick<HostOperationOptions, 'signal'>,
	) => Promise<PluginApplyReportSnapshot>
}

/**
 * Immutable, run-scoped selection of one Plugin node. It holds a canonical address
 * and any source or `/control` evidence, while each operation resolves current committed Host state.
 * All control functions are safe to extract. Closing the run revokes their admission.
 * Concrete source classes/forks and generated `/control` descriptors/forks provide typed
 * configuration (derived from `[PLUXEL_SPEC]` or control declarations; omitted when unconfigured)
 * and typed business instance access. Erased constructors and plain discovered addresses expose
 * dynamic configuration; plain addresses have no `instance()` method.
 */
export type ScriptPlugin<T extends PluginControlTarget = PluginControlTarget> =
	ScriptPluginOperations<T> & InstancePart<TargetDescriptor<T>> & ConfigPart<TargetDescriptor<T>>

/**
 * Host operations return values and throw ScriptError on control failures; Plugin target
 * selection is synchronous. Closing the run denies new calls and waits for accepted work;
 * it does not undo mutations.
 * Management values are snapshots. Business instance views admit each member access
 * in this scope and execute on the original provider object. Await business work
 * before the script finishes; nested resources retain their original ownership.
 */
export interface ScriptSdk {
	/** Borrow the root's built-ins and installed services. Effects are owned by this run. */
	readonly ctx: RootContext
	/**
	 * Select a Plugin synchronously, without reading Host state or starting it. Captures
	 * a validated target snapshot. The selector and all reference methods can be cached
	 * within this run without binding `this`; a closed run rejects further selection.
	 * Malformed targets, detached targets, and closed runs throw synchronously. Async control failures
	 * reject with ScriptError; unknown implementation defects retain their original errors.
	 *
	 * @example
	 * const counter = sdk.plugin(CounterPlugin)
	 * const east = sdk.plugin(InvoicePlugin.fork('east'))
	 * const { get, patch } = east.config
	 */
	readonly plugin: <const T extends PluginControlTarget>(target: T) => ScriptPlugin<T>
	readonly plugins: {
		/** Discover one bounded page; reuse nextCursor while this Host and its revisions are unchanged. */
		readonly list: (options?: ScriptPluginListOptions) => Promise<ScriptPluginSnapshot>
	}
	readonly policy: {
		readonly get: (options?: Pick<HostOperationOptions, 'signal'>) => Promise<ScriptPolicySnapshot>
		readonly validate: (
			values: HostPolicyPatch,
			options?: HostOperationOptions,
		) => Promise<ScriptPolicySnapshot>
		readonly patch: (
			values: HostPolicyPatch,
			options?: HostOperationOptions,
		) => Promise<ScriptPolicySnapshot>
		readonly reset: (
			keys?: readonly HostPolicyResetTargetInput[],
			options?: HostOperationOptions,
		) => Promise<ScriptPolicySnapshot>
	}
	readonly deployment: {
		readonly status: (owner?: PluginNodeTarget) => Promise<HostConfigState>
		readonly previewPendingDeployment: (
			options?: Pick<HostOperationOptions, 'signal'>,
		) => Promise<HostPendingDeployment | null>
		/** The document must still match the preview revision when adoption commits. */
		readonly reload: (
			options: HostConfigReloadOptions & Readonly<{ expectedRevision: string }>,
		) => Promise<DeploymentReloadSnapshot>
	}
	readonly vault: {
		/** Provision or delete a credential in an explicit node scope without returning its value. */
		readonly provision: (
			change: VaultProvisionChange,
			options?: VaultOperationOptions,
		) => Promise<void>
	}
	readonly updates: {
		readonly latest: () => Promise<RuntimeUpdateSnapshot | null>
	}
	readonly logs: {
		/** Configured history streams, including empty streams. Does not add a sink. */
		readonly streams: () => Promise<Readonly<{ rootId: string; streams: readonly LogStreamMeta[] }>>
		/** Mark the stream end. @defaultValue streamId "default" */
		readonly mark: (streamId?: string) => Promise<LogCursor>
		/** Preserves reset, replacement and retention-gap errors. @defaultValue limit 100 */
		readonly read: (cursor: LogCursor, options?: LogReadOptions) => Promise<ScriptLogSnapshot>
		/**
		 * Wait at most timeoutMs (1..300000) for a matching batch. Timeout returns an empty
		 * read; cancellation throws ScriptError and releases the subscription. Maximum limit 10000.
		 */
		readonly wait: (cursor: LogCursor, options: ScriptLogWaitOptions) => Promise<ScriptLogSnapshot>
	}
}
