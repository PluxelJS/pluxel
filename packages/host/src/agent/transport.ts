import { RpcTarget, type RpcStub } from 'capnweb'
import type { ScriptExecutor } from './runtime'
import {
	SCRIPT_PROTOCOL,
	SCRIPT_VALUE_BYTES,
	ScriptExecutionError,
	scriptFailure,
	snapshotJson,
	type JsonValue,
	type ScriptSubmission,
	type ScriptControlSubmission,
	type ScriptRunSnapshot,
	type ScriptFailure,
} from './protocol'
import {
	createPluginControlMaterialReader,
	parsePluginControlManifestIndex,
	parsePluginControlFileChunk,
	type PluginControlMaterialReader,
	type PluginControlMaterialsSnapshot,
} from './materials'
import type {
	PluginControlFileRequest,
	PluginControlManifestRequest,
	ScriptControlCallOptions,
	ScriptControlClient,
	ScriptControlResponse,
	ScriptControlResultOptions,
	ScriptControlTarget,
	ScriptTargetDescription,
} from '../script-control'

export const SCRIPT_CONTROL_PROTOCOL: typeof SCRIPT_PROTOCOL = SCRIPT_PROTOCOL
const CONTROL_RESPONSE_LIMITS = {
	bytes: 4 * SCRIPT_VALUE_BYTES,
	depth: 68,
	nodes: 100_128,
}
/** A private carrier authenticates a connection before it grants the shared control target. */
export interface ScriptConnectionTarget extends RpcTarget {
	connect(credentials: unknown): Promise<ScriptControlResponse<ScriptControlTarget>>
}

export async function connectScriptControl(
	endpoint: RpcStub<ScriptConnectionTarget>,
	credentials: unknown,
	options: Readonly<{ instanceId?: string }> = {},
): Promise<ScriptControlClient> {
	const response = await endpoint.connect(credentials)
	try {
		if (response.ok === false)
			throw restoreControlFailure(snapshotJson(response.error, CONTROL_RESPONSE_LIMITS))
		if (response.ok !== true || !response.value || typeof response.value.dup !== 'function')
			throw new ScriptExecutionError('protocol_mismatch', 'Invalid script connection response')
		return createScriptControlClient(response.value.dup(), options)
	} finally {
		response[Symbol.dispose]()
	}
}

export type ScriptControlTargetOptions = Readonly<{
	executor: ScriptExecutor
	subject: string
	/** Rechecked on every operation and after asynchronous preparation. */
	assertAuthorized(): void
	describe(): Readonly<Record<string, unknown>>
	/** The project loader owns realpath and source admission. */
	prepare?(input: ScriptSubmission): Promise<ScriptSubmission>
	/** Optional read-only catalog material source; it creates no additional execution owner. */
	materials?(): Promise<PluginControlMaterialsSnapshot>
}>

/** Connection disposal revokes this reference; runs remain owned by the executor. */
export function createScriptControlTarget(
	options: ScriptControlTargetOptions,
): ScriptControlTarget & Disposable {
	return new ScriptControlTargetImpl(options)
}

class ScriptControlTargetImpl extends RpcTarget implements ScriptControlTarget {
	readonly #options: ScriptControlTargetOptions
	readonly #lifetime = new AbortController()
	readonly #materials?: PluginControlMaterialReader
	constructor(options: ScriptControlTargetOptions) {
		super()
		this.#options = options
		this.#materials = options.materials
			? createPluginControlMaterialReader(options.materials)
			: undefined
	}
	#check(input: unknown, keys: readonly string[], discovery = false): Record<string, unknown> {
		if (this.#lifetime.signal.aborted)
			throw new ScriptExecutionError('unauthorized', 'Script control session is closed')
		this.#options.assertAuthorized()
		if (!isRecord(input) || Object.keys(input).some((key) => !keys.includes(key)))
			throw new ScriptExecutionError('invalid_request', 'Unexpected script control request fields')
		if (input.protocol !== SCRIPT_PROTOCOL)
			throw new ScriptExecutionError(
				'protocol_mismatch',
				'Script control protocol version mismatch',
			)
		if (
			(!discovery || input.instanceId !== undefined) &&
			input.instanceId !== this.#options.executor.instanceId
		)
			throw new ScriptExecutionError(
				'owner_changed',
				'The original script execution owner is unavailable',
			)
		return input
	}
	async #respond<T>(work: () => T | Promise<T>): Promise<ScriptControlResponse<T>> {
		try {
			return { ok: true, value: await work() }
		} catch (error) {
			return { ok: false, error: scriptFailure(error, 'invalid_request') }
		}
	}
	describe(input: unknown) {
		return this.#respond(() => {
			this.#check(input, ['protocol', 'instanceId'], true)
			return snapshotJson({
				...this.#options.describe(),
				protocol: SCRIPT_PROTOCOL,
				instanceId: this.#options.executor.instanceId,
				codeKinds: this.#options.executor.codeKinds,
			}) as unknown as ScriptTargetDescription
		})
	}
	submit(input: unknown) {
		return this.#respond(async () => {
			const request = this.#check(input, [
				'protocol',
				'instanceId',
				'runId',
				'code',
				'input',
				'timeoutMs',
			])
			const { protocol: _protocol, instanceId: _instanceId, ...submission } = request
			let prepared = submission as ScriptSubmission
			// Existing identities belong to the original run, even if its project source has since moved.
			try {
				this.#options.executor.result(prepared.runId, this.#options.subject)
				return await this.#options.executor.submit(prepared, this.#options.subject, () =>
					this.#check(input, ['protocol', 'instanceId', 'runId', 'code', 'input', 'timeoutMs']),
				)
			} catch (error) {
				if (error instanceof ScriptExecutionError && error.code === 'result_expired')
					return this.#options.executor.submit(prepared, this.#options.subject, () =>
						this.#check(input, ['protocol', 'instanceId', 'runId', 'code', 'input', 'timeoutMs']),
					)
				if (!(error instanceof ScriptExecutionError) || error.code !== 'run_not_found') throw error
			}
			if (this.#options.prepare) prepared = await this.#options.prepare(prepared)
			this.#check(input, ['protocol', 'instanceId', 'runId', 'code', 'input', 'timeoutMs'])
			return this.#options.executor.submit(prepared, this.#options.subject, () =>
				this.#check(input, ['protocol', 'instanceId', 'runId', 'code', 'input', 'timeoutMs']),
			)
		})
	}
	result(input: unknown) {
		return this.#respond(async () => {
			const fields = ['protocol', 'instanceId', 'runId', 'waitMs']
			const value = this.#check(input, fields)
			const id = runId(value)
			const waitMs = value.waitMs === undefined ? 0 : value.waitMs
			if (
				typeof waitMs !== 'number' ||
				!Number.isSafeInteger(waitMs) ||
				waitMs < 0 ||
				waitMs > 1000
			)
				throw new ScriptExecutionError(
					'invalid_request',
					'Result waitMs must be an integer from 0 to 1000',
				)
			const result =
				waitMs === 0
					? this.#options.executor.result(id, this.#options.subject)
					: await this.#options.executor.settled(id, this.#options.subject, {
							timeoutMs: waitMs,
							signal: this.#lifetime.signal,
						})
			this.#check(input, fields)
			return result
		})
	}
	cancel(input: unknown) {
		return this.#respond(() => {
			const value = this.#check(input, ['protocol', 'instanceId', 'runId'])
			return this.#options.executor.cancel(runId(value), this.#options.subject)
		})
	}
	control(input: unknown) {
		return this.#respond(() => {
			const value = this.#check(input, ['protocol', 'instanceId', 'runId', 'action', 'timeoutMs'])
			const { protocol: _protocol, instanceId: _instanceId, ...submission } = value
			return this.#options.executor.submitControl(
				submission as ScriptControlSubmission,
				this.#options.subject,
				() => this.#check(input, ['protocol', 'instanceId', 'runId', 'action', 'timeoutMs']),
			)
		})
	}
	materials(input: unknown) {
		return this.#respond(async () => {
			const value = this.#check(input, ['protocol', 'instanceId', 'page'])
			if (!this.#materials)
				throw new ScriptExecutionError(
					'control_material_unavailable',
					'This target does not expose control material',
				)
			const result = await this.#materials.manifest(value.page)
			this.#check(input, ['protocol', 'instanceId', 'page'])
			return result
		})
	}
	materialFile(input: unknown) {
		return this.#respond(() => {
			const value = this.#check(input, ['protocol', 'instanceId', 'file'])
			if (!this.#materials)
				throw new ScriptExecutionError(
					'control_material_unavailable',
					'This target does not expose control material',
				)
			return this.#materials.file(value.file)
		})
	}
	[Symbol.dispose](): void {
		this.#lifetime.abort(
			new ScriptExecutionError('session_closed', 'Script control session is closed'),
		)
		this.#materials?.[Symbol.dispose]()
	}
}

/** Owns the supplied stub. The first description fixes its owner; reconnection never retargets it. */
export function createScriptControlClient(
	target: RpcStub<ScriptControlTarget>,
	options: Readonly<{ instanceId?: string }> = {},
): ScriptControlClient {
	let instanceId = options.instanceId
	let closed = false
	const request = () => {
		if (closed)
			throw new ScriptExecutionError('session_closed', 'Script control client is disposed')
		return { protocol: SCRIPT_PROTOCOL, ...(instanceId ? { instanceId } : {}) }
	}
	const describe = async (
		callOptions?: ScriptControlCallOptions,
	): Promise<ScriptTargetDescription> => {
		callOptions?.signal?.throwIfAborted()
		const value = consumeControlResponse(
			await untilAbort(target.describe(request()), callOptions?.signal),
		)
		if (
			!isRecord(value) ||
			value.protocol !== SCRIPT_PROTOCOL ||
			typeof value.instanceId !== 'string' ||
			!Array.isArray(value.codeKinds) ||
			!value.codeKinds.every((kind) => kind === 'project' || kind === 'artifact')
		)
			throw new ScriptExecutionError('protocol_mismatch', 'Invalid script target description')
		if (instanceId && value.instanceId !== instanceId)
			throw new ScriptExecutionError(
				'owner_changed',
				'The original script execution owner is unavailable',
			)
		instanceId = value.instanceId
		return value as unknown as ScriptTargetDescription
	}
	const call = async (
		method: 'submit' | 'result' | 'cancel' | 'control',
		input: object,
		callOptions?: ScriptControlCallOptions,
	) => {
		callOptions?.signal?.throwIfAborted()
		if (!instanceId) await describe(callOptions)
		callOptions?.signal?.throwIfAborted()
		const value = consumeControlResponse(
			await untilAbort(target[method]({ ...request(), ...input }), callOptions?.signal),
		)
		return parseScriptRunSnapshot(value, instanceId!)
	}
	return Object.freeze({
		describe,
		submit: (input: ScriptSubmission, callOptions?: ScriptControlCallOptions) =>
			call('submit', input, callOptions),
		result: (id: string, resultOptions?: ScriptControlResultOptions) => {
			if (resultOptions !== undefined && !isRecord(resultOptions))
				throw new TypeError('ScriptControlClient.result options must be an object')
			const waitMs = resultOptions?.waitMs
			const signal = resultOptions?.signal
			return call(
				'result',
				{ runId: id, ...(waitMs === undefined ? {} : { waitMs }) },
				signal ? { signal } : undefined,
			)
		},
		cancel: (id: string, callOptions?: ScriptControlCallOptions) =>
			call('cancel', { runId: id }, callOptions),
		control: (input: ScriptControlSubmission, callOptions?: ScriptControlCallOptions) =>
			call('control', input, callOptions),
		materials: async (
			page?: PluginControlManifestRequest,
			callOptions?: ScriptControlCallOptions,
		) => {
			callOptions?.signal?.throwIfAborted()
			if (!instanceId) await describe(callOptions)
			callOptions?.signal?.throwIfAborted()
			return parsePluginControlManifestIndex(
				consumeControlResponse(
					await untilAbort(
						target.materials({ ...request(), ...(page ? { page } : {}) }),
						callOptions?.signal,
					),
				),
			)
		},
		materialFile: async (
			file: PluginControlFileRequest,
			callOptions?: ScriptControlCallOptions,
		) => {
			callOptions?.signal?.throwIfAborted()
			if (!instanceId) await describe(callOptions)
			callOptions?.signal?.throwIfAborted()
			return parsePluginControlFileChunk(
				consumeControlResponse(
					await untilAbort(target.materialFile({ ...request(), file }), callOptions?.signal),
				),
			)
		},
		[Symbol.dispose]() {
			if (closed) return
			closed = true
			target[Symbol.dispose]()
		},
	})
}

function untilAbort(task: unknown, signal?: AbortSignal): Promise<unknown> {
	const promise = Promise.resolve(task)
	if (!signal) return promise
	signal.throwIfAborted()
	return new Promise<unknown>((resolve, reject) => {
		const abort = () => {
			void promise.then(
				(value): undefined => {
					if (value && typeof value === 'object' && Symbol.dispose in value) {
						const dispose = (value as { [Symbol.dispose]?: unknown })[Symbol.dispose]
						if (typeof dispose === 'function') dispose.call(value)
					}
					return undefined
				},
				(): undefined => undefined,
			)
			reject(signal.reason)
		}
		signal.addEventListener('abort', abort, { once: true })
		promise.then(
			(value): undefined => {
				signal.removeEventListener('abort', abort)
				resolve(value)
				return undefined
			},
			(error): undefined => {
				signal.removeEventListener('abort', abort)
				reject(error)
				return undefined
			},
		)
	})
}

/** Consume the native RPC payload lifetime at the transmission boundary. */
function consumeControlResponse(response: unknown): JsonValue {
	if (!isRecord(response))
		throw new ScriptExecutionError('protocol_mismatch', 'Invalid script control response')
	const dispose = Object.getOwnPropertyDescriptor(response, Symbol.dispose)?.value
	try {
		if (
			dispose !== undefined &&
			(typeof dispose !== 'function' || !Reflect.deleteProperty(response, Symbol.dispose))
		)
			throw new ScriptExecutionError('protocol_mismatch', 'Invalid script response lifetime')
		// A valid result still fits when its run metadata and response envelope are added.
		const plain = snapshotJson(response, CONTROL_RESPONSE_LIMITS)
		if (!isRecord(plain))
			throw new ScriptExecutionError('protocol_mismatch', 'Invalid script response')
		if (plain.ok === true && 'value' in plain) return plain.value as JsonValue
		if (plain.ok === false) throw restoreControlFailure(plain.error)
		throw new ScriptExecutionError('protocol_mismatch', 'Invalid script response envelope')
	} finally {
		if (typeof dispose === 'function') dispose.call(response)
	}
}

/** The caller supplies a budgeted JSON snapshot, never author objects or RPC capabilities. */
function restoreControlFailure(value: unknown): ScriptExecutionError {
	if (
		!isRecord(value) ||
		typeof value.code !== 'string' ||
		typeof value.message !== 'string' ||
		(value.hint !== undefined && typeof value.hint !== 'string') ||
		(value.stack !== undefined && typeof value.stack !== 'string') ||
		// Domains own their reports; this boundary validates only the common failure envelope.
		(value.details !== undefined &&
			(!isRecord(value.details) ||
				typeof value.details.code !== 'string' ||
				typeof value.details.message !== 'string')) ||
		(value.diagnostics !== undefined &&
			(!Array.isArray(value.diagnostics) ||
				!value.diagnostics.every(
					(item) =>
						isRecord(item) &&
						typeof item.code === 'number' &&
						Number.isInteger(item.code) &&
						typeof item.message === 'string' &&
						(item.file === undefined || typeof item.file === 'string') &&
						(item.line === undefined ||
							(typeof item.line === 'number' &&
								Number.isSafeInteger(item.line) &&
								item.line > 0)) &&
						(item.column === undefined ||
							(typeof item.column === 'number' &&
								Number.isSafeInteger(item.column) &&
								item.column > 0)),
				)))
	)
		throw new ScriptExecutionError('protocol_mismatch', 'Invalid script failure response')
	const failure = value as unknown as ScriptFailure
	const error = new ScriptExecutionError(failure.code, failure.message, failure)
	if (failure.stack !== undefined) error.stack = failure.stack
	return error
}

export function parseScriptRunSnapshot(value: unknown, instanceId: string): ScriptRunSnapshot {
	if (
		!isRecord(value) ||
		value.instanceId !== instanceId ||
		typeof value.runId !== 'string' ||
		typeof value.requestHash !== 'string' ||
		!/^[a-f0-9]{64}$/.test(value.requestHash) ||
		typeof value.submittedAt !== 'string' ||
		!['queued', 'preparing', 'running', 'cancelling', 'succeeded', 'failed', 'cancelled'].includes(
			String(value.state),
		)
	)
		throw new ScriptExecutionError('protocol_mismatch', 'Invalid script run snapshot')
	return value as unknown as ScriptRunSnapshot
}
function runId(input: Record<string, unknown>): string {
	if (typeof input.runId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(input.runId))
		throw new ScriptExecutionError('invalid_request', 'Invalid run ID')
	return input.runId
}
function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === 'object' && !Array.isArray(value)
}
