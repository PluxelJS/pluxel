import { assertDataObject } from './config-records'
import type {
	ApplicationEnvironment,
	HostStartInputs,
	PortableApplicationFactory,
} from './application'
import { startApplicationRoot } from './embedded-application'
import { captureEnv } from './input-refs'
import type { CoreFacilitiesConfig, PluginConstructor } from '@pluxel/core'
import type { HostDocumentProvider } from '@pluxel/core/host'
import { requireStateHost, snapshotWorkerCoreFacilitiesConfig } from '@pluxel/core/internal'
import { createScriptScope } from './agent/sdk'
import type { PluginApplyReport } from './coordinator'
import type { ScriptSdk } from './agent/sdk-types'
import type { PluginHost } from './host'

export type { PluginHost } from './host'
export {
	defineHostService,
	HostServicePlanError,
	type HostService,
	type HostServiceDependencies,
} from './services'
export { HostApplicationStartupError, type HostApplicationStartup } from './application-start'

export type WorkerCoreConfig = Omit<CoreFacilitiesConfig, 'zenfs' | 'logtape' | 'vault'> &
	Readonly<{
		zenfs?: never
		logtape?: never
		vault?: Exclude<NonNullable<CoreFacilitiesConfig['vault']>, { backend: 'encrypted' }>
	}>

type Env = Readonly<Record<string, string | undefined>>
type EventContext = { waitUntil(promise: Promise<unknown>): void }
export type WorkerHostEventOptions = Readonly<{
	env?: Env
	ctx: EventContext
	signal?: AbortSignal
	responseBody?: never
}>
export type WorkerHostStreamingEventOptions = Readonly<{
	env?: Env
	ctx: EventContext
	signal: AbortSignal
	responseBody: 'scope'
}>

export type WorkerHostOptions = Readonly<{
	/**
	 * Document namespaces for this Worker deployment. Omit for root-local session storage.
	 * Read native bindings when a document operation runs inside the current event.
	 */
	documents?: HostDocumentProvider
}>

export interface WorkerHost extends AsyncDisposable {
	/** Borrow the resident application for this event. The callback owns one isolated script scope. */
	run<T>(event: WorkerHostEventOptions, run: (sdk: ScriptSdk) => T | Promise<T>): Promise<T>
	/** Keep the event scope until the body closes, errors, or is cancelled. */
	run(
		event: WorkerHostStreamingEventOptions,
		run: (sdk: ScriptSdk) => Response | Promise<Response>,
	): Promise<Response>
	/** Select the catalog for the accepted deployment after draining its events. Before startup, only publish the new references. */
	updateCatalog(
		select: (
			startup: ApplicationEnvironment,
		) => readonly PluginConstructor[] | Promise<readonly PluginConstructor[]>,
		options?: Readonly<{
			onGraphCommitted?: () => undefined
			signal?: AbortSignal
		}>,
	): Promise<PluginApplyReport | undefined>
	close(): Promise<void>
}

type Resident = {
	env: Env
	ready: Promise<PluginHost>
	host?: PluginHost
	events: Set<Promise<void>>
	retired: boolean
	closing?: Promise<void>
}

function untilAbort<T>(task: Promise<T>, signal?: AbortSignal): Promise<T> {
	if (!signal) return task
	signal.throwIfAborted()
	return new Promise((resolve, reject) => {
		const abort = () => reject(signal.reason)
		signal.addEventListener('abort', abort, { once: true })
		task.then(
			(value) => {
				signal.removeEventListener('abort', abort)
				return resolve(value)
			},
			(error) => {
				signal.removeEventListener('abort', abort)
				reject(error)
			},
		)
	})
}

/**
 * Await at Worker module top level for an in-memory application with a fixed deployment.
 * All startup hooks run under the module loader's deadline, without I/O, timers or randomness.
 * Use createWorkerApp if the application needs an event to start.
 */
export async function startWorkerHost(
	application: PortableApplicationFactory<WorkerCoreConfig>,
	input: HostStartInputs = {},
): Promise<WorkerHost> {
	if (typeof application !== 'function') throw new TypeError('[host] Application must be a factory')
	if (arguments.length > 2)
		throw new TypeError('[host] startWorkerHost expects an application and optional inputs')
	assertDataObject(input, 'startWorkerHost inputs', ['env'])
	const env = captureEnv(input.env)
	let starting = true
	try {
		const host = await startApplicationRoot(
			application,
			snapshotWorkerCoreFacilitiesConfig,
			env,
			() => starting,
		)
		return workerDriver(application, undefined, {
			env,
			host,
			ready: Promise.resolve(host),
			events: new Set(),
			retired: false,
		})
	} finally {
		// Restore the root's configured deadlines for all subsequent event and catalog operations.
		starting = false
	}
}

/** Create once in module scope. The first event starts the application inside a live I/O context. */
export function createWorkerApp(
	application: PortableApplicationFactory<WorkerCoreConfig>,
	options: WorkerHostOptions = {},
): WorkerHost {
	if (typeof application !== 'function') throw new TypeError('[host] Application must be a factory')
	if (arguments.length > 2)
		throw new TypeError('[host] createWorkerApp expects an application and optional options')

	assertDataObject(options, 'WorkerHost options', ['documents'])
	const documents = options.documents
	if (
		documents !== undefined &&
		(!documents ||
			typeof documents.open !== 'function' ||
			typeof documents.retention !== 'function')
	) {
		throw new TypeError('[host] WorkerHost documents requires open() and retention()')
	}
	return workerDriver(application, documents)
}

function workerDriver(
	application: PortableApplicationFactory<WorkerCoreConfig>,
	documents?: HostDocumentProvider,
	initial?: Resident,
): WorkerHost {
	const roots = new Set<Resident>()
	const fixedEnv = initial?.env
	let current = initial
	if (current) roots.add(current)
	let pending: Resident | undefined
	let control: Promise<void> | undefined
	let shutdown: Promise<void> | undefined

	function destroy(root: Resident) {
		return (root.closing ??= root.ready
			.then(
				(host) => host.close(),
				() => {},
			)
			.finally(() => roots.delete(root)))
	}
	function retire(root: Resident, ctx: EventContext) {
		root.retired = true
		if (root.events.size === 0) ctx.waitUntil(destroy(root))
	}
	function deploymentEnv(input: Env | undefined) {
		if (fixedEnv) {
			if (input !== undefined && captureEnv(input, fixedEnv) !== fixedEnv)
				throw new TypeError('[host] startWorkerHost uses a fixed deployment environment')
			return fixedEnv
		}
		const env = captureEnv(input, pending?.env ?? current?.env)
		return pending && env !== pending.env && current ? captureEnv(env, current.env) : env
	}
	function selectRoot(env: Env, ctx: EventContext) {
		if (pending?.env === env) return pending
		if (current?.env === env) return current
		const root: Resident = {
			env,
			events: new Set(),
			retired: false,
			ready: Promise.resolve().then(() =>
				startApplicationRoot(
					application,
					(input) => snapshotWorkerCoreFacilitiesConfig(input, documents),
					env,
				),
			),
		}
		const previous = pending
		pending = root
		roots.add(root)
		if (previous) retire(previous, ctx)
		// Keep cold startup owned by its originating event even if that client disconnects.
		ctx.waitUntil(
			root.ready.then(
				(host): undefined => {
					root.host = host
					if (pending === root) {
						if (current) retire(current, ctx)
						current = root
						pending = undefined
					}
					return undefined
				},
				() => {
					if (pending === root) pending = undefined
					retire(root, ctx)
				},
			),
		)
		return root
	}

	// Each control operation closes admission synchronously. Rejected updates release the queue.
	function exclusive<T>(operation: () => Promise<T>): Promise<T> {
		const task = (control ?? Promise.resolve()).then(operation)
		const clear = () => {
			if (control === barrier) control = undefined
		}
		const barrier = task.then(clear, clear)
		control = barrier
		return task
	}

	function run<T>(
		event: WorkerHostEventOptions,
		callback: (sdk: ScriptSdk) => T | Promise<T>,
	): Promise<T>
	function run(
		event: WorkerHostStreamingEventOptions,
		callback: (sdk: ScriptSdk) => Response | Promise<Response>,
	): Promise<Response>
	async function run(
		event: WorkerHostEventOptions | WorkerHostStreamingEventOptions,
		callback: (sdk: ScriptSdk) => unknown,
	) {
		assertDataObject(event, 'WorkerHost.run event', ['env', 'ctx', 'signal', 'responseBody'])
		const { ctx, signal, responseBody } = event
		if (!ctx || typeof ctx.waitUntil !== 'function')
			throw new TypeError('[host] WorkerHost.run requires ctx.waitUntil')
		if (typeof callback !== 'function')
			throw new TypeError('[host] WorkerHost.run requires a callback')
		if (responseBody !== undefined && (responseBody !== 'scope' || !signal))
			throw new TypeError(
				'[host] A scope-owned response body requires responseBody "scope" and signal',
			)
		signal?.throwIfAborted()
		// Snapshot before queuing. A caller can reuse or mutate its projection after invoking run.
		let env = deploymentEnv(event.env)
		if (control) {
			do {
				if (shutdown) throw new Error('[host] WorkerHost is closed')
				await untilAbort(control, signal)
			} while (control)
			// Rejoin the deployment selected by the preceding event, including other queued waiters.
			env = deploymentEnv(env)
		}
		if (shutdown) throw new Error('[host] WorkerHost is closed')
		signal?.throwIfAborted()
		const root = selectRoot(env, ctx)
		const completion = Promise.withResolvers<void>()
		// A completion belongs to the event doing the I/O. workerd follows those promises across
		// contexts when a catalog update or shutdown drains several simultaneous requests.
		root.events.add(completion.promise)
		let scope: ReturnType<typeof createScriptScope> | undefined
		let retained = false
		async function releaseEvent() {
			try {
				await using _lease = {
					async [Symbol.asyncDispose]() {
						root.events.delete(completion.promise)
						if (root.retired && root.events.size === 0) await destroy(root)
					},
				}
				try {
					await scope?.dispose()
				} finally {
					if (root.host) await requireStateHost(root.host.ctx).flushPending()
				}
			} finally {
				completion.resolve()
			}
		}
		await using _event = {
			async [Symbol.asyncDispose]() {
				if (!retained) await releaseEvent()
			},
		}
		ctx.waitUntil(completion.promise)
		const host = root.host ?? (await untilAbort(root.ready, signal))
		signal?.throwIfAborted()
		scope = createScriptScope({ ctx: host.ctx, signal })
		const result = await callback(scope.sdk)
		if (responseBody !== 'scope') return result
		if (!(result instanceof Response)) throw new TypeError('[host] Expected a streaming Response')
		if (!result.body) return result
		const response = retainResponseBody(
			result,
			result.body,
			{ ctx, signal },
			{ close: releaseEvent, abort: scope.abort },
		)
		retained = true
		return response
	}

	function close() {
		return (shutdown ??= exclusive(async () => {
			const results = await Promise.allSettled(
				[...roots].map(async (root) => {
					root.retired = true
					await Promise.all(root.events)
					await destroy(root)
				}),
			)
			current = pending = undefined
			const failures = results.flatMap((r) => (r.status === 'rejected' ? [r.reason] : []))
			if (failures.length > 0) throw new AggregateError(failures, '[host] Worker shutdown failed')
		}))
	}

	return {
		run,
		async updateCatalog(select, options = {}) {
			if (shutdown) throw new Error('[host] WorkerHost is closed')
			if (typeof select !== 'function')
				throw new TypeError('[host] Worker catalog updates require a select callback')
			assertDataObject(options, 'WorkerHost.updateCatalog options', ['onGraphCommitted', 'signal'])
			const { onGraphCommitted, signal } = options
			if (onGraphCommitted !== undefined && typeof onGraphCommitted !== 'function')
				throw new TypeError(
					'[host] WorkerHost.updateCatalog options.onGraphCommitted must be a function',
				)
			signal?.throwIfAborted()
			const notifyCommitted = onGraphCommitted
				? (): undefined => {
						if (onGraphCommitted() !== undefined)
							throw new TypeError(
								'[host] WorkerHost.updateCatalog onGraphCommitted must return undefined',
							)
						return undefined
					}
				: undefined
			return exclusive(async () => {
				signal?.throwIfAborted()
				await untilAbort(Promise.all(Array.from(roots, (root) => Promise.all(root.events))), signal)
				// Aborting the last cold waiter leaves its boot alive under waitUntil.
				if (pending)
					await untilAbort(
						pending.ready.catch(() => {}),
						signal,
					)
				signal?.throwIfAborted()
				if (current) {
					const plugins = await untilAbort(
						Promise.resolve(
							select(Object.freeze({ env: current.env as ApplicationEnvironment['env'] })),
						),
						signal,
					)
					signal?.throwIfAborted()
					return current.host!.updateCatalog(plugins, {
						...(notifyCommitted ? { onGraphCommitted: notifyCommitted } : {}),
						...(signal ? { signal } : {}),
					})
				}
				notifyCommitted?.()
				return undefined
			})
		},
		close,
		[Symbol.asyncDispose]: close,
	}
}

function retainResponseBody(
	response: Response,
	body: ReadableStream<Uint8Array>,
	{ signal, ctx }: Pick<WorkerHostStreamingEventOptions, 'signal' | 'ctx'>,
	lifetime: { close(): Promise<void>; abort(reason?: unknown): void },
): Response {
	const reader = body.getReader()
	let output: ReadableStreamDefaultController<Uint8Array>
	let settlement: Promise<void> | undefined
	let cancelled = false
	const abort = () => {
		cancelled = true
		output.error(signal.reason)
		ctx.waitUntil(settle(true, signal.reason))
	}
	const settle = (cancel: boolean, reason?: unknown): Promise<void> =>
		(settlement ??= (async () => {
			signal.removeEventListener('abort', abort)
			try {
				if (cancel) {
					lifetime.abort(reason)
					await reader.cancel(reason)
				}
			} finally {
				reader.releaseLock()
				await lifetime.close()
			}
		})())
	const wrapped = new Response(
		new ReadableStream<Uint8Array>(
			{
				start(controller) {
					output = controller
				},
				async pull(controller) {
					let chunk: Awaited<ReturnType<typeof reader.read>>
					try {
						chunk = await reader.read()
					} catch (error) {
						await using _lifetime = { [Symbol.asyncDispose]: () => settle(false) }
						throw error
					}
					if (cancelled) return
					if (chunk.done) {
						await settle(false)
						if (!cancelled) controller.close()
					} else {
						controller.enqueue(chunk.value)
					}
				},
				cancel(reason) {
					cancelled = true
					return settle(true, reason)
				},
			},
			{ highWaterMark: 0 },
		),
		response,
	)
	signal.addEventListener('abort', abort, { once: true })
	if (signal.aborted) abort()
	return wrapped
}

export {
	defineApplication,
	plugin,
	type ApplicationEnvironment,
	type PortableApplication,
	type PortableApplicationFactory,
	type HostStartInputs,
	type HostEnvironmentVariables,
	type HostPluginDeclaration,
	type HostExternalPluginDeclaration,
	type HostPluginNodeOptions,
	type PortablePluginNodeOptionsFor,
	type HostConfigDeclaration,
	type ConfigDeclarationInput,
	type EnvInputFormat,
	type EnvOptions,
	type EnvValueRef,
	type SecretValueRef,
	fromEnv,
	inlineSecret,
	InputBindingError,
} from './application'
export {
	HostPolicyPersistenceError,
	PluginGraphRejectedError,
	PluginRestartUnavailableError,
	PluginStartUnavailableError,
	type HostOperationOptions,
	type PluginApplyReport,
} from './coordinator'
export {
	PluginCatalogError,
	type PluginCatalogErrorCode,
	type PluginCatalogSnapshot,
} from './catalog'
export type {
	HostPluginControlSnapshot,
	HostPluginStatusOverview,
	HostPluginStatusSnapshot,
	HostPluginStatusIssue,
	HostPluginReconciliationCode,
} from './status'
export type {
	HostDeployment,
	HostPluginConfig,
	HostConfigState,
	HostConfigReloadOptions,
	HostConfigReloadApplication,
	HostConfigReloadResult,
	HostPendingDeployment,
	HostConfigInputSnapshot,
	HostConfigSecret,
	HostPluginConfigResult,
	HostPluginConfigResultOk,
	HostPluginConfigResultErr,
	ConfigAdoptionSource,
} from './config'
export type { HostConfigOptions } from './config-records'
export type { HostConfigSource } from './config-store'
export type {
	HostGraphPolicySnapshot,
	HostForkPolicy,
	HostProviderDefault,
	HostDependencyOverride,
	HostPolicyOptions,
	HostPolicyInput,
	HostPolicyPatch,
	HostPolicyResetTarget,
	HostPolicyResetTargetInput,
	HostGlobalPolicyField,
	HostNodePolicyTarget,
	HostNodePolicyTargetInput,
	HostNodePolicyMode,
	HostAutoStartChoice,
	HostAutoStartChoiceInput,
	HostForkChoice,
	HostForkChoiceInput,
	HostProviderDefaultInput,
	HostDependencyOverrideChoice,
	HostDependencyOverrideInput,
	HostPolicyValues,
	HostPolicyField,
	HostPolicyModes,
	HostExecutionPolicy,
	HostExecutionPolicyField,
} from './policy'
export type { HostPolicySnapshot, HostNodePolicySelection } from './state-store'
export type { HostPolicy, HostPolicyResult } from './policy-management'
export type {
	HostForkEnsureOptions,
	HostForkEnsureResult,
	HostForkRemoveOptions,
	HostForkRemoveResult,
} from './forks'
export {
	ConfigMutationRejectedError,
	HostPolicyMutationRejectedError,
	type HostPolicyMutationRejection,
} from './mutation'
export type { PluginReconciliationIssue } from './reconcile'
export type { HostVaultInventory, HostVaultInventoryStatus } from './vault-inventory'
export type { HostInputMode } from './input-mode'
export type { HostPersistenceResult, HostPersistenceRetention } from './persistence'
export type { HostDocumentProvider, HostDocumentStorage } from '@pluxel/core/host'
export { DeploymentRevisionConflict, type HostDocumentOptions } from './document-storage'
export { DeploymentDocumentError, type DeploymentObservation } from './deployment-document'
export type {
	DeploymentReloadFailure,
	DeploymentReloadSnapshot,
	PluginApplyReportSnapshot,
	PluginApplyCommitSummary,
	PluginApplyLifecycleIssue,
	PluginApplyLifecycleErrorInfo,
} from './apply-report'
export type {
	PluginArtifactSnapshot,
	PluginExecutionSnapshot,
	PluginRecentUpdateSnapshot,
	PluginUpdateBatchSnapshot,
	PluginUpdateLifecycleIssue,
	RuntimeUpdateError,
	RuntimeUpdateSnapshot,
} from './execution'
export { ScriptError } from './agent/sdk-outcomes'
export type {
	PluginControlTarget,
	Script,
	ScriptContext,
	ScriptSdk,
	ScriptPlugin,
	ScriptPluginConfig,
	ScriptPluginSnapshot,
	ScriptPluginListOptions,
	ScriptPluginListError,
	ScriptLogWaitOptions,
	ScriptRunError,
	ScriptOperationError,
	ScriptTargetError,
	ScriptControlError,
	ScriptConfigSnapshot,
	ScriptConfigError,
	ScriptPolicySnapshot,
	ScriptPolicyError,
	ScriptInstanceError,
	ScriptLifecycleError,
	ScriptLogSnapshot,
	ScriptLogError,
	ScriptErrorDetails,
} from './agent'
