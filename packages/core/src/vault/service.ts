import type { StandardSchemaV1 } from '@standard-schema/spec'
import type { Context } from '../context/Context'
import type { FsPromises } from '../fs/service'
import { ownerInvocationSignal } from '../internal/owner-invocations'
import { recordSecurityEvent, type SecurityEvent } from '../internal/security'
import { isStandardSchemaV1, safeParseStandardSchema } from '../services/config/standardSchema'
import { ageRecipients, parseAgeIdentities } from './age'
import {
	emptyNamespace,
	openRelease,
	decodeBytes,
	sealVault,
	type NamespaceState,
	type ReleaseData,
} from './archive'
import { snapshotVaultList, validatePrefix } from './bindings'
import { VaultError, vaultIo } from './error'
import { sameBytes } from './files'
import { VaultMount } from './mount'
import { checkVaultSignal, runVaultOperation } from './operation'
import { MAX_RELEASE_PLAIN_BYTES, VAULT_IDENTITY_ENV } from './options'
import { ownerNamespace, validateKey } from './paths'
import type {
	VaultAdminState,
	VaultBlobHandle,
	VaultBlobsHandle,
	VaultKvTransaction,
	VaultListOptions,
	VaultMetadata,
	VaultMetadataScope,
	VaultOperationOptions,
	VaultRecordSnapshot,
	VaultReleaseRecord,
	VaultScope,
	VaultConfig,
	VaultStatusError,
	VaultWriteOptions,
} from './types'
import { cloneJson, freezeJson, sameJson } from './value'

const FULL_VERIFY_INTERVAL_MS = 1000

class Queue {
	private tail = Promise.resolve()
	run<T>(action: () => Promise<T>): Promise<T> {
		const result = this.tail.then(action)
		this.tail = result.then(
			(): undefined => undefined,
			(): undefined => undefined,
		)
		return result
	}
	drain(): Promise<void> {
		return this.tail
	}
}

type Observer = { key: string; notify(snapshot: VaultRecordSnapshot): void }
type Scope = {
	state: NamespaceState
	loaded: boolean
	writing: boolean
	inCallback: boolean
	writer: Queue
	blobWriter: Queue
	bytes?: Uint8Array
	stamp?: string
	checkedAt?: number
	refresh?: { forced: boolean; task: Promise<void> }
	commit?: Promise<void>
	names?: readonly string[]
	error?: VaultStatusError
	exact: Map<string, Set<Observer>>
	prefixes: Set<Observer>
}

type BatchActivity = { active: boolean }
type BatchContext = Pick<
	import('node:async_hooks').AsyncLocalStorage<BatchActivity>,
	'getStore' | 'run'
>
type VaultKvOperations = Omit<import('./types').VaultKvHandle, 'read'>

function batchContext(): BatchContext | undefined {
	// Avoid a Node import in browser and Worker builds. Browser transactions guard active scopes.
	if (typeof process === 'undefined') return undefined
	const Storage = process.getBuiltinModule?.('async_hooks')?.AsyncLocalStorage
	return Storage ? new Storage<BatchActivity>() : undefined
}

function status(error: unknown): VaultStatusError {
	return error instanceof VaultError
		? { code: error.code, message: error.message }
		: { code: 'io', message: 'Vault storage operation failed.' }
}

function readOnly(): never {
	throw new VaultError('read_only', 'Vault source is read-only.')
}

function checkListener(listener: unknown): void {
	if (typeof listener !== 'function')
		throw new VaultError('invalid_config', 'Vault watcher requires a listener function.')
}

function lowerBound(items: readonly string[], value: string, exclusive = false): number {
	let start = 0
	let end = items.length
	while (start < end) {
		const mid = (start + end) >>> 1
		if (items[mid]! < value || (exclusive && items[mid] === value)) start = mid + 1
		else end = mid
	}
	return start
}

function page(names: readonly string[], options: VaultListOptions): string[] {
	const limit = options.limit ?? 100
	const prefix = options.prefix ?? ''
	const first = Math.max(
		lowerBound(names, prefix),
		options.after === undefined ? 0 : lowerBound(names, options.after, true),
	)
	const result: string[] = []
	for (
		let i = first;
		i < names.length && result.length < limit && names[i]!.startsWith(prefix);
		i++
	)
		result.push(names[i]!)
	return result
}

export function auditVault(
	ctx: Context,
	action: SecurityEvent['action'],
	success: boolean,
	message: string,
	error?: unknown,
): void {
	recordSecurityEvent(ctx, {
		area: 'vault',
		action,
		status: success ? 'success' : 'failure',
		message,
		...(!success ? { reason: status(error).code } : {}),
	})
}

/** Root owns key material, committed snapshots and the single watcher poll. */
export class VaultService {
	private readonly observed = new Map<string, Scope>()
	private readonly scopes = new Map<string, Scope>()
	private readonly adminQueue = new Queue()
	private readonly transactions?: BatchContext
	private readonly backend: VaultAdminState['backend']
	private readonly identityEnv: string
	private readonly mount?: VaultMount
	private sealed?: Uint8Array
	private deployIdentity?: string
	private identityPresent?: boolean
	private release?: ReleaseData
	private ready?: Promise<void>
	private opened = false
	private closed = false
	private failure?: VaultStatusError
	private timer?: ReturnType<typeof setInterval>
	private polling?: Promise<void>
	private activeCallbacks = 0
	private activeOperations = 0
	private drain?: PromiseWithResolvers<void>
	private maintenance = 0
	private barrier?: PromiseWithResolvers<void>

	constructor(
		private readonly ctx: Context,
		config: VaultConfig,
		store:
			| { fs: FsPromises; ensureDirectory(): Promise<void>; ensureReplaceable(): Promise<void> }
			| undefined,
		private readonly overlays: ReadonlyMap<string, ReadonlyMap<string, VaultRecordSnapshot>>,
		private readonly openedEvent: () => void,
	) {
		this.backend = config.backend ?? 'bindings'
		this.identityEnv = config.deployIdentityEnv ?? VAULT_IDENTITY_ENV
		this.deployIdentity = config.deployIdentity
		if (config.backend === 'sealed') this.sealed = config.ciphertext
		if (config.backend === 'encrypted') {
			if (!store) throw new VaultError('invalid_config', 'Writable Vault requires a filesystem.')
			this.mount = new VaultMount(store.fs, config, store.ensureDirectory, store.ensureReplaceable)
			this.transactions = batchContext()
			ownerInvocationSignal(ctx.root).addEventListener('abort', () => this.stopPoll(), {
				once: true,
			})
		}
	}

	private assertOpen(): void {
		if (this.closed) throw new VaultError('access_denied', 'Vault is closed.')
	}

	private async configuredIdentity(): Promise<boolean> {
		if (this.identityPresent !== undefined) return this.identityPresent
		const keys = parseAgeIdentities(this.deployIdentity)
		await ageRecipients(keys)
		return (this.identityPresent = keys.length > 0)
	}

	prepare(identity?: string, signal?: AbortSignal): Promise<void> {
		this.assertOpen()
		checkVaultSignal(signal)
		if (this.opened) return Promise.resolve()
		if (this.ready) {
			const pending = this.ready
			return identity === undefined ? pending : pending.catch(() => this.prepare(identity, signal))
		}
		this.ready = this.adminQueue
			.run(async () => {
				const selected = identity ?? this.deployIdentity
				if (identity === undefined) await this.configuredIdentity()
				checkVaultSignal(signal)
				if (this.sealed) this.release = await openRelease(this.sealed, selected)
				else if (this.mount) await vaultIo(() => this.mount!.open(selected, signal), signal)
				this.opened = true
				this.failure = undefined
				this.sealed = undefined
				this.identityPresent ??= false
				this.deployIdentity = undefined
				if (this.mount || this.release) {
					auditVault(this.ctx, 'unlock', true, 'Vault opened.')
					const warning = this.mount?.warning
					if (warning) this.ctx.root.logger.warn('Vault identity warning {code}', warning)
					this.openedEvent()
				}
			})
			.catch((error: unknown) => {
				this.ready = undefined
				this.failure = status(error)
				auditVault(this.ctx, 'unlock', false, 'Vault open failed.', error)
				throw error
			})
		return this.ready
	}

	async hasConfigState(id: string): Promise<boolean> {
		if (this.mount) return vaultIo(() => this.mount!.hasState(id))
		return this.backend === 'sealed' && (!this.opened || this.release?.namespaces.has(id) === true)
	}

	async describe(): Promise<VaultAdminState> {
		this.assertOpen()
		const info = await this.mount?.inspect()
		let identityPresent = false
		let identityError: VaultStatusError | undefined
		try {
			identityPresent = await this.configuredIdentity()
		} catch (error) {
			identityError = status(error)
		}
		const present = !!info?.present || this.backend === 'sealed'
		const unlocked = this.backend === 'bindings' || this.opened
		const lastError =
			this.failure ??
			info?.error ??
			identityError ??
			Array.from(this.scopes.values()).find((s) => s.error)?.error
		return {
			backend: this.backend,
			writable: this.backend === 'encrypted',
			present,
			unlocked,
			unlockedBy: this.mount?.material?.source ?? (this.release ? 'deploy' : null),
			...(!unlocked &&
			(present || info?.externalOnly) &&
			!info?.hostIdentityPresent &&
			!identityPresent &&
			!lastError
				? { reason: 'unlock_required' as const }
				: {}),
			...(lastError ? { lastError } : {}),
			hostIdentityPresent: !!info?.hostIdentityPresent,
			deploy: {
				env: this.identityEnv,
				identityPresent,
				recipients: [...(this.mount?.material?.recipients ?? [])],
			},
		}
	}

	async unlock(identity?: string, signal?: AbortSignal): Promise<VaultAdminState> {
		const state = await this.describe()
		if (identity === undefined && state.reason === 'unlock_required') return state
		await this.prepare(identity, signal)
		return this.describe()
	}

	async preflight(signal?: AbortSignal): Promise<VaultAdminState> {
		return this.audited(
			'preflight',
			'Vault readiness verified.',
			'Vault readiness check failed.',
			async () => {
				await this.prepare(undefined, signal)
				return this.describe()
			},
		)
	}

	private async audited<T>(
		action: SecurityEvent['action'],
		success: string,
		failure: string,
		run: () => Promise<T>,
	): Promise<T> {
		try {
			const result = await run()
			auditVault(this.ctx, action, true, success)
			return result
		} catch (error) {
			auditVault(this.ctx, action, false, failure, error)
			throw error
		}
	}

	async rekey(recipients?: readonly string[], signal?: AbortSignal): Promise<void> {
		const mount = this.writableMount()
		this.assertMaintenanceAllowed()
		if (
			recipients !== undefined &&
			(!Array.isArray(recipients) || recipients.some((key) => typeof key !== 'string'))
		)
			throw new VaultError(
				'invalid_config',
				'Vault deployment recipients must be an array of strings.',
			)
		const selected = recipients && [...recipients]
		await this.prepare(undefined, signal)
		return this.exclusive(signal, async () => {
			const before = mount.material!.recipients
			try {
				await vaultIo(() => mount.rekey(selected, signal), signal)
				const after = mount.material!.recipients
				const added = after.filter((recipient) => !before.includes(recipient)).length
				const removed = before.filter((recipient) => !after.includes(recipient)).length
				auditVault(
					this.ctx,
					'rekey',
					true,
					`Vault envelope updated (${added} recipients added, ${removed} removed).`,
				)
			} catch (error) {
				auditVault(this.ctx, 'rekey', false, 'Vault envelope update failed.', error)
				throw error
			}
		})
	}

	async ensureHostKey(signal?: AbortSignal): Promise<string> {
		const mount = this.writableMount()
		return this.exclusive(signal, () =>
			this.audited(
				'ensureHostKey',
				'Vault local identity confirmed.',
				'Vault local identity could not be prepared.',
				() => vaultIo(() => mount.ensureIdentity(signal), signal),
			),
		)
	}

	async rotateHostKey(signal?: AbortSignal): Promise<VaultAdminState> {
		await this.maintenanceOf('rotateHostKey', 'Vault local identity rotated.', signal, (mount) =>
			mount.rotateHostKey(signal),
		)
		return this.describe()
	}

	async rotateDataKey(signal?: AbortSignal): Promise<VaultAdminState> {
		await this.maintenanceOf('rotateDataKey', 'Vault data key rotated.', signal, (mount) =>
			mount.rewrite('rotate', signal),
		)
		return this.describe()
	}

	verify(signal?: AbortSignal): Promise<{ namespaces: number; blobs: number }> {
		return this.maintenanceOf('verify', 'Vault mount verified.', signal, (mount) =>
			mount.verify(signal),
		)
	}

	async compact(signal?: AbortSignal): Promise<{ removedTombstones: number }> {
		const removedTombstones = await this.maintenanceOf(
			'compact',
			'Vault tombstones compacted.',
			signal,
			(mount) => mount.rewrite('compact', signal),
		)
		return { removedTombstones }
	}

	exportSealed(
		scopes: readonly VaultScope[],
		recipients: readonly string[],
		signal?: AbortSignal,
	): Promise<Uint8Array> {
		return this.maintenanceOf('export', 'Vault sealed release exported.', signal, async (mount) => {
			const records: VaultReleaseRecord[] = []
			let unsealedBlobBytes = 0
			try {
				for (const scope of scopes) {
					checkVaultSignal(signal)
					const id = ownerNamespace(scope.owner, scope.namespace)
					const loaded = await mount.readState(id)
					if (loaded.bytes) {
						const state = await mount.decodeState(id, loaded.bytes)
						for (const [key, revision] of Object.entries(state.revisions)) {
							records.push(
								Object.hasOwn(state.kv, key)
									? { ...scope, key, revision, kind: 'kv', value: state.kv[key] }
									: { ...scope, key, revision, kind: 'kv-delete' },
							)
						}
					}
					for (const key of await mount.listBlobs(id, signal)) {
						checkVaultSignal(signal)
						const bytes = await mount.readBlob(id, key)
						if (!bytes)
							throw new VaultError(
								'invalid_format',
								'A Vault blob disappeared during release export.',
							)
						records.push({ ...scope, kind: 'blob', key, bytes })
						unsealedBlobBytes += bytes.length
						if (unsealedBlobBytes > MAX_RELEASE_PLAIN_BYTES)
							throw new VaultError('invalid_format', 'Vault release exceeds 16 MiB.')
					}
				}
				return await sealVault(records, recipients, { signal })
			} finally {
				for (const record of records) if (record.kind === 'blob') record.bytes.fill(0)
			}
		})
	}

	private writableMount(): VaultMount {
		this.assertOpen()
		return this.mount ?? readOnly()
	}

	private async maintenanceOf<T>(
		action: SecurityEvent['action'],
		message: string,
		signal: AbortSignal | undefined,
		run: (mount: VaultMount) => Promise<T>,
	): Promise<T> {
		const mount = this.writableMount()
		this.assertMaintenanceAllowed()
		const state = await mount.inspect()
		if (!state.present) throw new VaultError('access_denied', 'Vault mount has no published state.')
		await this.prepare(undefined, signal)
		return this.exclusive(signal, () =>
			this.audited(action, message, 'Vault maintenance failed.', () =>
				vaultIo(() => run(mount), signal),
			),
		)
	}

	private assertMaintenanceAllowed(): void {
		if (this.transactions ? this.transactions.getStore()?.active : this.activeCallbacks > 0)
			throw new VaultError('invalid_config', 'Vault maintenance cannot run inside a transaction.')
	}

	assertWriteAllowed(id: string): void {
		if (
			this.transactions
				? this.transactions.getStore()?.active
				: this.scopes.get(id)?.inCallback || (this.maintenance > 0 && this.activeCallbacks > 0)
		)
			throw new VaultError(
				'invalid_config',
				'Use the transaction handle for Vault writes inside a batch.',
			)
	}

	private async idle(): Promise<void> {
		if (this.activeOperations > 0) await (this.drain ??= Promise.withResolvers<void>()).promise
	}

	async access<T>(
		action: () => Promise<T>,
		options?: VaultOperationOptions,
		writeScope?: string,
	): Promise<T> {
		this.assertOpen()
		if (writeScope !== undefined) this.assertWriteAllowed(writeScope)
		const nestedRead =
			writeScope === undefined &&
			(this.transactions ? this.transactions.getStore()?.active : this.activeCallbacks > 0)
		while (this.barrier && !nestedRead) await this.barrier.promise
		this.assertOpen()
		checkVaultSignal(options?.signal)
		this.activeOperations++
		try {
			return await action()
		} finally {
			if (--this.activeOperations === 0) {
				this.drain?.resolve()
				this.drain = undefined
			}
		}
	}

	private exclusive<T>(signal: AbortSignal | undefined, run: () => Promise<T>): Promise<T> {
		this.assertOpen()
		this.assertMaintenanceAllowed()
		const barrier = (this.barrier ??= Promise.withResolvers<void>())
		this.maintenance++
		return this.adminQueue
			.run(async () => {
				await this.idle()
				checkVaultSignal(signal)
				return run()
			})
			.finally(() => {
				if (--this.maintenance === 0) {
					this.barrier = undefined
					barrier.resolve()
				}
			})
	}

	private scope(id: string): Scope {
		let scope = this.scopes.get(id)
		if (!scope) {
			scope = {
				state: this.release?.namespaces.get(id) ?? emptyNamespace(),
				loaded: !this.mount,
				writing: false,
				inCallback: false,
				writer: new Queue(),
				blobWriter: new Queue(),
				exact: new Map(),
				prefixes: new Set(),
			}
			this.scopes.set(id, scope)
		}
		return scope
	}

	private listNames(id: string, scope: Scope): readonly string[] {
		const bound = this.overlays.get(id)
		return (scope.names ??= Object.freeze(
			[...new Set([...Object.keys(scope.state.kv), ...(bound?.keys() ?? [])])]
				.filter((key) => bound?.get(key)?.exists !== false)
				.sort(),
		))
	}

	private snapshot(id: string, state: NamespaceState, key: string): VaultRecordSnapshot {
		const bound = this.overlays.get(id)?.get(key)
		if (bound)
			return bound.exists && bound.value instanceof Uint8Array
				? Object.freeze({ ...bound, value: bound.value.slice() })
				: bound
		return Object.freeze({
			key,
			revision: state.revisions[key] ?? 0,
			source: 'kv',
			writable: !!this.mount,
			...(Object.hasOwn(state.kv, key)
				? { exists: true as const, value: state.kv[key] }
				: { exists: false as const, value: undefined }),
		})
	}

	private publish(
		id: string,
		scope: Scope,
		state: NamespaceState,
		bytes: Uint8Array | undefined,
		keys: Iterable<string>,
	): void {
		const before = scope.state
		scope.state = state
		scope.bytes = bytes
		scope.loaded = true
		scope.error = undefined
		for (const key of keys) {
			if (this.overlays.get(id)?.has(key)) continue
			const existed = Object.hasOwn(before.kv, key)
			const exists = Object.hasOwn(state.kv, key)
			if (!existed && !exists) continue
			const membershipChanged = existed !== exists
			if (membershipChanged) scope.names = undefined
			const exact = scope.exact.get(key)
			if (!exact && scope.prefixes.size === 0) continue
			if (
				!membershipChanged &&
				before.revisions[key] === state.revisions[key] &&
				sameJson(before.kv[key], state.kv[key])
			)
				continue
			const snapshot = this.snapshot(id, state, key)
			for (const watcher of exact ?? []) watcher.notify(snapshot)
			for (const watcher of scope.prefixes)
				if (key.startsWith(watcher.key)) watcher.notify(snapshot)
		}
	}

	private async sync(id: string, scope: Scope, forced = false): Promise<void> {
		const mount = this.mount
		if (!mount) return
		if (scope.refresh) {
			if (!forced || scope.refresh.forced) return scope.refresh.task
			await scope.refresh.task.catch(() => {})
			return this.sync(id, scope, true)
		}
		const task = vaultIo(async () => {
			const now = performance.now()
			const allowStat =
				!forced &&
				!scope.error &&
				scope.checkedAt !== undefined &&
				now - scope.checkedAt < FULL_VERIFY_INTERVAL_MS
			const result = await mount.readState(id, allowStat ? scope.stamp : undefined)
			if (result.unchanged) return
			scope.checkedAt = now
			scope.stamp = result.stamp
			const { bytes } = result
			if (scope.loaded && sameBytes(bytes, scope.bytes)) {
				scope.error = undefined
				return
			}
			if (!bytes && scope.bytes)
				throw new VaultError('invalid_format', 'An opened Vault namespace file disappeared.')
			const state = bytes ? await mount.decodeState(id, bytes) : emptyNamespace()
			this.publish(
				id,
				scope,
				state,
				bytes,
				new Set([...Object.keys(scope.state.revisions), ...Object.keys(state.revisions)]),
			)
		})
			.catch((error: unknown) => {
				scope.error = status(error)
				throw error
			})
			.finally(() => {
				scope.refresh = undefined
			})
		scope.refresh = { forced, task }
		return task
	}

	private async readScope(id: string, strict = false): Promise<Scope> {
		const scope = this.scope(id)
		try {
			if (scope.commit) await scope.commit.catch(() => {})
			if (strict || !scope.writing) await this.sync(id, scope, strict)
			else await scope.refresh?.task
		} catch (error) {
			if (!scope.loaded || strict) throw error
		}
		return scope
	}

	private startPoll(): void {
		if (!this.mount || this.timer || this.closed || ownerInvocationSignal(this.ctx.root).aborted)
			return
		this.timer = setInterval(() => {
			if (this.polling) return
			this.polling = runVaultOperation(this.ctx, () =>
				this.access(async () => {
					await Promise.all(
						[...this.observed]
							.filter(([, scope]) => !scope.writing)
							.map(([id, scope]) => this.sync(id, scope).catch(() => {})),
					)
				}),
			)
				.catch(() => {})
				.finally(() => {
					this.polling = undefined
				})
		}, 250)
		if (typeof this.timer === 'object' && 'unref' in this.timer) this.timer.unref()
	}

	private stopPoll(): void {
		if (this.timer) clearInterval(this.timer)
		this.timer = undefined
	}

	async close(): Promise<void> {
		this.closed = true
		this.stopPoll()
		await this.polling
		await this.idle()
		await this.adminQueue.drain()
		this.mount?.close()
		this.opened = false
		this.ready = undefined
		this.release = undefined
		this.sealed = undefined
		this.deployIdentity = undefined
		for (const scope of this.scopes.values()) scope.state = emptyNamespace()
		this.observed.clear()
		this.scopes.clear()
	}

	private async runBatch<T>(scope: Scope, action: () => T | Promise<T>): Promise<T> {
		const activity = { active: true }
		this.activeCallbacks++
		scope.inCallback = true
		try {
			return await (this.transactions ? this.transactions.run(activity, action) : action())
		} finally {
			activity.active = false
			scope.inCallback = false
			this.activeCallbacks--
		}
	}

	kv(ctx: Context, id: string): VaultKvOperations {
		const scope = this.scope(id)
		const batch = <T>(
			run: (tx: VaultKvTransaction) => T | Promise<T>,
			options?: VaultOperationOptions,
		): Promise<T> => {
			this.assertWriteAllowed(id)
			return scope.writer.run(async () => {
				const mount = this.writableMount()
				checkVaultSignal(options?.signal)
				scope.writing = true
				try {
					await this.sync(id, scope, true)
					checkVaultSignal(options?.signal)
					const baseline = scope.state
					const changed = new Map<string, VaultRecordSnapshot>()
					let active = true
					const check = () => {
						if (!active) throw new VaultError('access_denied', 'Vault transaction is closed.')
					}
					const get = (key: string) => {
						check()
						validateKey(key)
						return changed.get(key) ?? this.snapshot(id, baseline, key)
					}
					const write = (
						key: string,
						remove: boolean,
						value: unknown,
						writeOptions?: VaultWriteOptions,
					) => {
						const current = get(key)
						checkVaultSignal(writeOptions?.signal)
						if (!current.writable) readOnly()
						const expected = writeOptions?.expectedRevision
						if (expected !== undefined) {
							if (!Number.isSafeInteger(expected) || expected < 0)
								throw new VaultError(
									'invalid_config',
									'Vault expected revision must be a nonnegative safe integer.',
								)
							if (expected !== current.revision)
								throw new VaultError('revision_conflict', 'Vault record revision has changed.')
						}
						if (remove && !current.exists) return current
						if (current.revision >= Number.MAX_SAFE_INTEGER)
							throw new VaultError('invalid_format', 'Vault revision exhausted.')
						const next: VaultRecordSnapshot = Object.freeze({
							...current,
							revision: current.revision + 1,
							...(remove
								? { exists: false as const, value: undefined }
								: {
										exists: true as const,
										value: freezeJson(cloneJson(value, mount.limits.valueBytes)),
									}),
						})
						changed.set(key, next)
						return next
					}
					let result: T
					try {
						result = await this.runBatch(scope, () =>
							run({
								get: get as VaultKvTransaction['get'],
								read: async <Schema extends StandardSchemaV1>(key: string, schema: Schema) => {
									check()
									if (!isStandardSchemaV1(schema))
										throw new VaultError('invalid_config', 'Vault read requires a Standard Schema.')
									const record = get(key)
									if (!record.exists) return record
									const parsed = await safeParseStandardSchema(schema, record.value)
									check()
									if (!parsed.success)
										throw new VaultError(
											'validation_failed',
											'Vault credential does not satisfy its declared schema.',
										)
									return Object.freeze({
										...record,
										value: parsed.output as StandardSchemaV1.InferOutput<Schema>,
									})
								},
								set: (key, value, opts) => write(key, false, value, opts),
								delete: (key, opts) => write(key, true, undefined, opts),
								keys: (opts) => {
									check()
									const settings = snapshotVaultList(opts)
									checkVaultSignal(settings.signal)
									const names = new Set(this.listNames(id, scope))
									for (const [key, record] of changed) {
										if (record.exists) names.add(key)
										else names.delete(key)
									}
									return Object.freeze(page([...names].sort(), settings))
								},
							}),
						)
					} finally {
						active = false
					}
					checkVaultSignal(options?.signal)
					if (changed.size > 0) {
						while (scope.refresh) await scope.refresh.task
						if (scope.error) await this.sync(id, scope, true)
						if (baseline !== scope.state)
							throw new VaultError(
								'revision_conflict',
								'Vault state changed during the transaction.',
							)
						const state: NamespaceState = {
							kv: Object.assign(Object.create(null), baseline.kv),
							revisions: Object.assign(Object.create(null), baseline.revisions),
						}
						for (const [key, record] of changed) {
							if (record.exists) state.kv[key] = record.value
							else delete state.kv[key]
							state.revisions[key] = record.revision
						}
						scope.commit = vaultIo(async () => {
							scope.stamp = undefined
							const bytes = await mount.putState(id, state, options?.signal)
							this.publish(id, scope, state, bytes, changed.keys())
						}, options?.signal).finally(() => {
							scope.commit = undefined
						})
						await scope.commit
					}
					return result
				} finally {
					scope.writing = false
				}
			})
		}
		const subscribe = (
			key: string,
			prefix: boolean,
			listener: (snapshot: VaultRecordSnapshot) => void | Promise<void>,
			signal?: AbortSignal,
		) => {
			let closed = false
			let running = false
			const pending = new Map<string, VaultRecordSnapshot>()
			const observers = prefix ? scope.prefixes : (scope.exact.get(key) ?? new Set<Observer>())
			const dispose = () => {
				if (closed) return
				closed = true
				signal?.removeEventListener('abort', disposeSubscription)
				pending.clear()
				observers.delete(observer)
				if (!prefix && observers.size === 0) scope.exact.delete(key)
				if (scope.exact.size === 0 && scope.prefixes.size === 0) this.observed.delete(id)
				if (this.observed.size === 0) this.stopPoll()
			}
			const schedule = () => {
				if (closed || running || pending.size === 0) return
				running = true
				queueMicrotask(() => {
					void drain()
				})
			}
			const drain = async () => {
				try {
					while (pending.size > 0 && !closed) {
						const next = pending.values().next().value!
						pending.delete(next.key)
						try {
							await runVaultOperation(ctx, async () => listener(next))
						} catch {
							if (!ownerInvocationSignal(ctx).aborted && !ownerInvocationSignal(ctx.root).aborted)
								ctx.logger.error('Vault watch listener failed.')
						}
					}
				} finally {
					running = false
					schedule()
				}
			}
			const observer = {
				key,
				notify(value: VaultRecordSnapshot) {
					if (closed) return
					pending.set(value.key, value)
					schedule()
				},
			}
			const registration = ctx.effects.defer(dispose, { tag: 'VaultWatch' })
			const disposeSubscription = () => {
				void registration.dispose()
			}
			signal?.addEventListener('abort', disposeSubscription, { once: true })
			observers.add(observer)
			if (!prefix) scope.exact.set(key, observers)
			this.observed.set(id, scope)
			this.startPoll()
			return disposeSubscription
		}

		return {
			get: async (key, options) => {
				validateKey(key)
				const current = await this.readScope(id, options?.verify === true)
				checkVaultSignal(options?.signal)
				return this.snapshot(id, current.state, key) as never
			},
			set: (key, value, opts) => batch((tx) => tx.set(key, value, opts), opts),
			delete: (key, opts) => batch((tx) => tx.delete(key, opts), opts),
			batch,
			keys: async (opts) => {
				const settings = snapshotVaultList(opts)
				const current = await this.readScope(id, true)
				checkVaultSignal(settings.signal)
				return Object.freeze(page(this.listNames(id, current), settings))
			},
			watch: async (key, listener, options) => {
				validateKey(key)
				checkListener(listener)
				await this.readScope(id, true)
				checkVaultSignal(options?.signal)
				const dispose = subscribe(key, false, listener as never, options?.signal)
				return Object.freeze({
					snapshot: this.snapshot(id, scope.state, key) as never,
					dispose,
					[Symbol.dispose]: dispose,
				})
			},
			watchPrefix: async (prefix, listener, options) => {
				validatePrefix(prefix)
				checkListener(listener)
				await this.readScope(id, true)
				checkVaultSignal(options?.signal)
				const names = this.listNames(id, scope)
				const start = lowerBound(names, prefix)
				if (names[start + 1000]?.startsWith(prefix))
					throw new VaultError('invalid_config', 'Vault watch prefix exceeds 1000 initial records.')
				const dispose = subscribe(prefix, true, listener as never, options?.signal)
				return Object.freeze({
					snapshots: Object.freeze(
						page(names, { prefix, limit: 1000 }).map((key) => this.snapshot(id, scope.state, key)),
					) as never,
					dispose,
					[Symbol.dispose]: dispose,
				})
			},
		}
	}

	private async blobNames(id: string, signal?: AbortSignal): Promise<string[]> {
		const mount = this.mount
		const names = mount
			? await vaultIo(() => mount.listBlobs(id, signal), signal)
			: [...(this.release?.blobs.get(id)?.keys() ?? [])].sort()
		checkVaultSignal(signal)
		return names
	}

	blobs(
		id: string,
	): Pick<VaultBlobsHandle, 'list'> & { open(name: string): Omit<VaultBlobHandle, 'writeText'> } {
		const mount = this.mount
		const sealed = this.release?.blobs.get(id)
		const writer = this.scope(id).blobWriter
		return {
			list: async (options) => {
				const settings = snapshotVaultList(options)
				return Object.freeze(page(await this.blobNames(id, settings.signal), settings))
			},
			open: (name) => {
				validateKey(name)
				const readBytes = async (options?: VaultOperationOptions) => {
					const base64 = sealed?.get(name)
					const bytes = mount
						? await vaultIo(() => mount.readBlob(id, name))
						: base64 === undefined
							? undefined
							: decodeBytes(base64)
					if (options?.signal?.aborted) {
						bytes?.fill(0)
						checkVaultSignal(options.signal)
					}
					return bytes
				}
				const write = (
					options: VaultOperationOptions | undefined,
					use: (writable: VaultMount) => Promise<void>,
				) => {
					this.assertWriteAllowed(id)
					return writer.run(async () => {
						checkVaultSignal(options?.signal)
						if (!mount) readOnly()
						await vaultIo(() => use(mount), options?.signal)
					})
				}
				return {
					exists: async (options) => {
						const exists = mount
							? await vaultIo(() => mount.existsBlob(id, name))
							: (sealed?.has(name) ?? false)
						checkVaultSignal(options?.signal)
						return exists
					},
					readBytes,
					readText: async (options) => {
						const bytes = await readBytes(options)
						if (!bytes) return undefined
						try {
							return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
						} catch {
							throw new VaultError('invalid_format', 'Vault blob is not valid UTF-8.')
						} finally {
							bytes.fill(0)
						}
					},
					writeBytes: (bytes, options) =>
						write(options, (writable) => writable.putBlob(id, name, bytes, options?.signal)),
					delete: (options) =>
						write(options, (writable) => writable.removeBlob(id, name, options?.signal)),
				}
			},
		}
	}

	/** Side-effect-free count of present KV records and blobs for one scope without disclosing names or values. */
	async countScope(
		id: string,
		signal?: AbortSignal,
	): Promise<Readonly<{ kvCount: number; blobCount: number }>> {
		const bound = this.overlays.get(id)
		let kvKeys: Iterable<string> = []
		const existing = this.scopes.get(id)
		if (existing?.loaded) {
			kvKeys = Object.keys(existing.state.kv)
		} else if (this.mount) {
			const { bytes } = await vaultIo(() => this.mount!.readState(id), signal)
			if (bytes) {
				const decoded = await vaultIo(() => this.mount!.decodeState(id, bytes), signal)
				kvKeys = Object.keys(decoded.kv)
			}
		} else if (this.release) {
			const sealed = this.release.namespaces.get(id)
			if (sealed) kvKeys = Object.keys(sealed.kv)
		}
		const kvCount = new Set([...kvKeys, ...(bound?.keys() ?? [])]).size
		const blobs = await this.blobNames(id, signal)
		const blobCount = blobs.length
		checkVaultSignal(signal)
		return Object.freeze({ kvCount, blobCount })
	}

	inventory(
		id: string,
		scope: Pick<VaultMetadataScope, 'kv' | 'blobs'>,
		signal: AbortSignal,
	): Promise<Readonly<{ kv?: readonly string[]; blobs?: readonly string[] }>> {
		return this.audited(
			'metadata',
			'Vault inventory names read.',
			'Vault inventory names could not be read.',
			async () => {
				const kv = scope.kv ? this.listNames(id, await this.readScope(id, true)) : undefined
				const blobs = scope.blobs ? Object.freeze(await this.blobNames(id, signal)) : undefined
				checkVaultSignal(signal)
				return Object.freeze({ ...(kv ? { kv } : {}), ...(blobs ? { blobs } : {}) })
			},
		)
	}

	async metadata(
		id: string,
		scope: Pick<VaultMetadataScope, 'kv' | 'blobs'>,
		options: VaultListOptions,
	): Promise<VaultMetadata> {
		return this.audited(
			'metadata',
			'Vault metadata read.',
			'Vault metadata could not be read.',
			async () => {
				let kv: VaultMetadata['kv']
				if (scope.kv) {
					const { state } = await this.readScope(id, true)
					const names = [
						...new Set([...Object.keys(state.kv), ...(this.overlays.get(id)?.keys() ?? [])]),
					].sort()
					kv = Object.freeze(
						page(names, options).map((key) => {
							const { exists, source, writable, revision } = this.snapshot(id, state, key)
							return Object.freeze({ key, exists, source, writable, revision })
						}),
					)
				}
				const blobs = scope.blobs ? Object.freeze(await this.blobs(id).list(options)) : undefined
				checkVaultSignal(options.signal)
				return Object.freeze({ ...(kv ? { kv } : {}), ...(blobs ? { blobs } : {}) })
			},
		)
	}
}
