import type { Context } from '../context/Context'
import type { FsPromises } from '../fs/service'
import { runVaultOperation } from './operation'
import { recordSecurityEvent } from '../internal/security'
import {
	emptyNamespace,
	openRelease,
	decodeBytes,
	type NamespaceState,
	type ReleaseData,
} from './archive'
import { VaultMount } from './mount'
import { sealedBlobPath, validateKey } from './paths'
import { VaultError } from './error'
import { cloneJson, freezeJson } from './value'
import type {
	VaultAdminState,
	VaultBlobsHandle,
	VaultKeyPair,
	VaultKvHandle,
	VaultKvTransaction,
	VaultListOptions,
	VaultMetadata,
	VaultMetadataScope,
	VaultRecordSnapshot,
	VaultServiceConfig,
	VaultWriteOptions,
	VaultStatusError,
} from './types'

const IDENTITY_ENV = 'PLUXEL_VAULT_DEPLOY_IDENTITY'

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
	drain() {
		return this.tail
	}
}

type Observer = { key: string; notify(snapshot: VaultRecordSnapshot): void }
type Scope = {
	state: NamespaceState
	loaded: boolean
	writing: boolean
	writer: Queue
	bytes?: Uint8Array
	refresh?: Promise<void>
	names?: string[]
	error?: VaultStatusError
	exact: Map<string, Set<Observer>>
	prefixes: Set<Observer>
}

function status(error: unknown): VaultStatusError {
	return {
		code: error instanceof VaultError ? error.code : 'IO',
		message: error instanceof Error ? error.message : 'Vault I/O failed',
	}
}
function readOnly(): never {
	throw new VaultError('READ_ONLY', 'Vault source is read-only.')
}
function lowerBound(items: readonly string[], value: string, exclusive = false): number {
	let start = 0,
		end = items.length
	while (start < end) {
		const mid = (start + end) >>> 1
		if (items[mid]! < value || (exclusive && items[mid] === value)) start = mid + 1
		else end = mid
	}
	return start
}
function page(names: readonly string[], options: VaultListOptions = {}): string[] {
	const limit = options.limit ?? 100
	if (!Number.isInteger(limit) || limit < 1 || limit > 1000)
		throw new VaultError('INVALID_CONFIG', 'Vault list limit must be between 1 and 1000.')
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

/** Root owns key material, committed snapshots and the single watcher poll. */
export class VaultService {
	private readonly observed = new Map<string, Scope>()
	private readonly scopes = new Map<string, Scope>()
	private readonly adminQueue = new Queue()
	private release?: ReleaseData
	private readonly mount?: VaultMount
	private ready?: Promise<void>
	private opened = false
	private failure?: VaultStatusError
	private timer?: ReturnType<typeof setInterval>
	private polling?: Promise<void>
	constructor(
		private readonly ctx: Context,
		private readonly config: VaultServiceConfig,
		store: FsPromises | undefined,
		private readonly overlays: ReadonlyMap<string, ReadonlyMap<string, VaultRecordSnapshot>>,
		private readonly openedEvent: () => void,
	) {
		if (config.backend === 'encrypted') {
			if (!store) throw new VaultError('INVALID_CONFIG', 'Writable Vault requires a filesystem.')
			this.mount = new VaultMount(store, config)
		}
	}
	prepare(): Promise<void> {
		return (this.ready ??= this.adminQueue
			.run(async () => {
				if (this.config.backend === 'sealed')
					this.release = await openRelease(this.config.ciphertext, this.config.deployIdentity)
				else await this.mount?.open()
				this.opened = true
				this.failure = undefined
				if (this.mount || this.release) {
					recordSecurityEvent(this.ctx, {
						area: 'vault',
						action: 'unlock',
						status: 'success',
						reason: this.mount?.material?.source ?? 'deploy',
						message: 'Vault opened.',
					})
					this.openedEvent()
				}
			})
			.catch((error: unknown) => {
				this.ready = undefined
				this.failure = status(error)
				recordSecurityEvent(this.ctx, {
					area: 'vault',
					action: 'unlock',
					status: 'failure',
					reason: this.failure.code,
					message: 'Vault open failed.',
				})
				throw error
			}))
	}
	async describe(): Promise<VaultAdminState> {
		const info = await this.mount?.inspect()
		const present = !!info?.envelope || this.config.backend === 'sealed'
		const bindings = !this.mount && this.config.backend !== 'sealed'
		const unlocked = bindings || this.opened
		const lastError = this.failure ?? Array.from(this.scopes.values()).find((s) => s.error)?.error
		return {
			present,
			unlocked,
			unlockedBy: this.mount?.material?.source ?? (this.release ? 'deploy' : null),
			...(!unlocked && present && !info?.hostIdentity && !this.config.deployIdentity
				? { reason: 'unlock_required' as const }
				: {}),
			...(lastError ? { lastError } : {}),
			hostIdentityPresent: !!info?.hostIdentity,
			deploy: {
				env: IDENTITY_ENV,
				identityPresent: !!this.config.deployIdentity,
				recipients: [...(this.mount?.material?.recipients ?? [])],
			},
		}
	}
	async unlock() {
		const state = await this.describe()
		if (state.reason === 'unlock_required') return state
		await this.prepare()
		return this.describe()
	}
	async rekey(recipients?: readonly string[]) {
		if (!this.mount) readOnly()
		await this.prepare()
		try {
			await this.adminQueue.run(() => this.mount!.rekey(recipients))
			recordSecurityEvent(this.ctx, {
				area: 'vault',
				action: 'rekey',
				status: 'success',
				message: 'Vault key envelope replaced.',
			})
		} catch (error) {
			recordSecurityEvent(this.ctx, {
				area: 'vault',
				action: 'rekey',
				status: 'failure',
				reason: status(error).code,
				message: 'Vault key envelope update failed.',
			})
			throw error
		}
	}
	async ensureHostKey() {
		if (!this.mount) readOnly()
		return this.adminQueue.run(async () => {
			const { identityToRecipient } = await import('age-encryption')
			return identityToRecipient(await this.mount!.ensureIdentity())
		})
	}
	private scope(id: string) {
		let scope = this.scopes.get(id)
		if (!scope) {
			scope = {
				state: this.release?.namespaces.get(id) ?? emptyNamespace(),
				loaded: !this.mount,
				writing: false,
				writer: new Queue(),
				exact: new Map(),
				prefixes: new Set(),
			}
			this.scopes.set(id, scope)
		}
		return scope
	}
	private listNames(id: string, scope: Scope) {
		return (scope.names ??= [
			...new Set([...Object.keys(scope.state.kv), ...(this.overlays.get(id)?.keys() ?? [])]),
		].sort())
	}
	private snapshot(id: string, state: NamespaceState, key: string): VaultRecordSnapshot {
		return (
			this.overlays.get(id)?.get(key) ??
			Object.freeze({
				key,
				value: state.kv[key],
				exists: Object.hasOwn(state.kv, key),
				revision: state.revisions[key] ?? 0,
				source: 'kv' as const,
				writable: !!this.mount,
			})
		)
	}
	private publish(
		id: string,
		scope: Scope,
		state: NamespaceState,
		bytes: Uint8Array | undefined,
		keys: Iterable<string>,
	) {
		const before = scope.state
		scope.state = state
		scope.bytes = bytes
		scope.loaded = true
		scope.error = undefined
		for (const key of keys) {
			if (this.overlays.get(id)?.has(key)) continue
			if (Object.hasOwn(before.kv, key) !== Object.hasOwn(state.kv, key)) scope.names = undefined
			for (const w of scope.exact.get(key) ?? []) w.notify(this.snapshot(id, state, key))
			for (const w of scope.prefixes)
				if (key.startsWith(w.key)) w.notify(this.snapshot(id, state, key))
		}
	}
	private sync(id: string, scope: Scope): Promise<void> {
		if (!this.mount) return Promise.resolve()
		const mount = this.mount
		return (scope.refresh ??= (async () => {
			const bytes = await mount.readState(id)
			if (
				scope.loaded &&
				(bytes === scope.bytes ||
					(bytes &&
						scope.bytes &&
						bytes.length === scope.bytes.length &&
						bytes.every((b, i) => b === scope.bytes![i])))
			) {
				scope.error = undefined
				return
			}
			if (!bytes && scope.bytes)
				throw new VaultError('INVALID_FORMAT', 'An opened Vault namespace file disappeared.')
			const state = bytes ? await mount.decodeState(id, bytes) : emptyNamespace()
			const changed = new Set([
				...Object.keys(scope.state.revisions),
				...Object.keys(state.revisions),
			])
			this.publish(id, scope, state, bytes, changed)
		})()
			.catch((err: unknown) => {
				scope.error = status(err)
				throw err
			})
			.finally(() => {
				scope.refresh = undefined
			}))
	}
	private async readScope(id: string, strict = false): Promise<Scope> {
		const scope = this.scope(id)
		try {
			if (scope.writing) await scope.refresh
			else await this.sync(id, scope)
		} catch (error) {
			if (!scope.loaded || strict) throw error
		}
		if (strict && scope.error) throw new VaultError('IO', 'Vault scope could not be verified.')
		return scope
	}
	private startPoll() {
		if (!this.mount || this.timer) return
		this.timer = setInterval(() => {
			if (this.polling) return
			this.polling = Promise.all(
				[...this.observed]
					.filter(([, s]) => !s.writing)
					.map(([id, s]) => this.sync(id, s).catch(() => {})),
			)
				.then((): undefined => undefined)
				.finally(() => {
					this.polling = undefined
				})
		}, 250)
		if (typeof this.timer === 'object' && 'unref' in this.timer) this.timer.unref()
	}
	private stopIdlePoll() {
		if (this.timer && this.observed.size === 0) {
			clearInterval(this.timer)
			this.timer = undefined
		}
	}
	async close() {
		if (this.timer) clearInterval(this.timer)
		await this.polling
		await this.flush()
		this.mount?.material?.raw.fill(0)
		this.release = undefined
		for (const scope of this.scopes.values()) scope.state = emptyNamespace()
		this.observed.clear()
		this.scopes.clear()
	}
	async flush() {
		await Promise.all([...this.scopes.values()].map((s) => s.writer.drain()))
		await this.adminQueue.drain()
	}
	kv(ctx: Context, id: string): VaultKvHandle {
		const scope = this.scope(id)
		const batch = <T>(run: (tx: VaultKvTransaction) => T | Promise<T>): Promise<T> =>
			scope.writer.run(async () => {
				if (!this.mount) readOnly()
				scope.writing = true
				try {
					await this.sync(id, scope)
					const changed = new Map<string, VaultRecordSnapshot>()
					let active = true
					const check = (key?: string) => {
						if (!active) throw new VaultError('ACCESS_DENIED', 'Vault transaction is closed.')
						if (key !== undefined) validateKey(key)
					}
					const get = (key: string) => {
						check()
						validateKey(key)
						return changed.get(key) ?? this.snapshot(id, scope.state, key)
					}
					const write = (
						key: string,
						value: unknown,
						options: VaultWriteOptions | undefined,
						remove: boolean,
					) => {
						const current = get(key)
						if (!current.writable) readOnly()
						if (
							options?.expectedRevision !== undefined &&
							options.expectedRevision !== current.revision
						)
							throw new VaultError('REVISION_CONFLICT', 'Vault record revision has changed.')
						if (current.revision >= Number.MAX_SAFE_INTEGER)
							throw new VaultError('INVALID_FORMAT', 'Vault revision exhausted.')
						const next = Object.freeze({
							...current,
							exists: !remove,
							value: remove ? undefined : freezeJson(cloneJson(value)),
							revision: current.revision + 1,
						})
						changed.set(key, next)
						return next
					}
					let result: T
					try {
						result = await run({
							get: get as VaultKvTransaction['get'],
							set: (k, v, o) => write(k, v, o, false),
							delete: (k, o) => write(k, undefined, o, true),
							keys: (opts) => {
								check()
								const names = new Set(this.listNames(id, scope))
								for (const [key, r] of changed) {
									if (r.exists) names.add(key)
									else names.delete(key)
								}
								return Object.freeze(page([...names].sort(), opts))
							},
						})
					} finally {
						active = false
					}
					if (changed.size > 0) {
						const state: NamespaceState = {
							kv: Object.assign(Object.create(null), scope.state.kv),
							revisions: Object.assign(Object.create(null), scope.state.revisions),
						}
						for (const [key, r] of changed) {
							if (r.exists) state.kv[key] = r.value
							else delete state.kv[key]
							state.revisions[key] = r.revision
						}
						const bytes = await this.mount.putState(id, state)
						this.publish(id, scope, state, bytes, changed.keys())
					}
					return result
				} finally {
					scope.writing = false
				}
			})
		const subscribe = (
			initial: readonly VaultRecordSnapshot[],
			key: string,
			prefix: boolean,
			listener: (snapshot: VaultRecordSnapshot) => void | Promise<void>,
		) => {
			let closed = false
			let running = false
			const snapshots = new Map(initial.map((snapshot) => [snapshot.key, JSON.stringify(snapshot)]))
			const pending = new Map<string, VaultRecordSnapshot>()
			const observers = prefix ? scope.prefixes : (scope.exact.get(key) ?? new Set<Observer>())
			const dispose = () => {
				if (closed) return
				closed = true
				snapshots.clear()
				pending.clear()
				observers.delete(observer)
				if (!prefix && observers.size === 0) scope.exact.delete(key)
				if (scope.exact.size === 0 && scope.prefixes.size === 0) this.observed.delete(id)
				this.stopIdlePoll()
			}
			const schedule = () => {
				if (closed || running || pending.size === 0) return
				running = true
				const drain = async () => {
					await Promise.resolve()
					try {
						while (pending.size > 0 && !closed) {
							const next = pending.values().next().value!
							pending.delete(next.key)
							try {
								await runVaultOperation(ctx, () => Promise.resolve(listener(next)))
							} catch {
								/* Committed storage is independent of consumer application. */
							}
						}
					} finally {
						running = false
						schedule()
					}
				}
				void drain()
			}
			const observer = {
				key,
				prefix,
				notify(value: VaultRecordSnapshot) {
					const encoded = JSON.stringify(value)
					if (closed || snapshots.get(value.key) === encoded) return
					snapshots.set(value.key, encoded)
					pending.set(value.key, value)
					schedule()
				},
			}
			const registration = ctx.effects.defer(dispose, { tag: 'VaultWatch' })
			observers.add(observer)
			if (!prefix) scope.exact.set(key, observers)
			this.observed.set(id, scope)
			this.startPoll()
			return (): void => {
				void registration.dispose()
			}
		}

		return {
			get: async (key) => {
				validateKey(key)
				const s = await this.readScope(id)
				return this.snapshot(id, s.state, key) as never
			},
			set: (key, value, opts) => batch((tx) => tx.set(key, value, opts)),
			delete: (key, opts) => batch((tx) => tx.delete(key, opts)),
			batch,
			keys: async (opts) =>
				Object.freeze(page(this.listNames(id, await this.readScope(id, true)), opts)),
			watch: async (key, listener) => {
				validateKey(key)
				await this.readScope(id, true)
				const r = this.snapshot(id, scope.state, key)
				return Object.freeze({
					snapshot: r as never,
					dispose: subscribe([r], key, false, listener as never),
				})
			},
			watchPrefix: async (prefix, listener) => {
				if (typeof prefix !== 'string' || prefix.length > 512)
					throw new VaultError('INVALID_CONFIG', 'Invalid Vault prefix.')
				await this.readScope(id, true)
				const names = this.listNames(id, scope)
				const start = lowerBound(names, prefix)
				if (names[start + 1000]?.startsWith(prefix))
					throw new VaultError('INVALID_CONFIG', 'Vault watch prefix exceeds 1000 initial records.')
				const initial = Object.freeze(
					page(names, { prefix, limit: 1000 }).map((k) => this.snapshot(id, scope.state, k)),
				)
				return Object.freeze({
					snapshots: initial as never,
					dispose: subscribe(initial, prefix, true, listener as never),
				})
			},
		}
	}
	blobs(id: string): VaultBlobsHandle {
		const mount = this.mount
		const sealed = this.release?.blobs.get(id)
		return {
			list: async () => (mount ? mount.listBlobs(id) : [...(sealed?.keys() ?? [])].sort()),
			open: (name) => {
				validateKey(name)
				const readBytes = async () => {
					if (mount) return mount.readBlob(id, name)
					const b = sealed?.get(name)
					return b === undefined ? undefined : decodeBytes(b)
				}
				return {
					describe: () => ({ path: mount?.describeBlob(id, name) ?? sealedBlobPath(id, name) }),
					exists: async () => (mount ? mount.existsBlob(id, name) : (sealed?.has(name) ?? false)),
					readBytes,
					readText: async () => {
						const b = await readBytes()
						return b && new TextDecoder().decode(b)
					},
					writeBytes: async (b) => (mount ? mount.putBlob(id, name, b) : readOnly()),
					writeText: async (s) =>
						mount ? mount.putBlob(id, name, new TextEncoder().encode(s)) : readOnly(),
					remove: async () => (mount ? mount.removeBlob(id, name) : readOnly()),
				}
			},
		}
	}
	async metadata(
		id: string,
		scope: Pick<VaultMetadataScope, 'kv' | 'blobs'>,
	): Promise<VaultMetadata> {
		const s = scope.kv ? await this.readScope(id, true) : undefined
		const kv =
			s &&
			this.listNames(id, s).map((key) => {
				const { exists, source, writable, revision } = this.snapshot(id, s.state, key)
				return Object.freeze({ key, exists, source, writable, revision })
			})
		return Object.freeze({
			...(kv ? { kv: Object.freeze(kv) } : {}),
			...(scope.blobs ? { blobs: Object.freeze(await this.blobs(id).list()) } : {}),
		})
	}
}

export async function generateDeployKey(): Promise<VaultKeyPair> {
	const { generateIdentity, identityToRecipient } = await import('age-encryption')
	const privateKey = await generateIdentity()
	return { privateKey, publicKey: await identityToRecipient(privateKey), envName: IDENTITY_ENV }
}
