import type { Context as PluxelContext } from '../../context/Context'
import type { StandardSchemaV1 } from '@standard-schema/spec'
import { pluginNodeIndexKey, type PluginNodeAddress } from '../../plugins/runtime/identity'
import { safeParseStandardSchema } from './standardSchema'
import { ConfigValidationError } from './types'
import { groupConfigIssues } from './ops'
import {
	immutableConfigRecord,
	exposeConfigRecord,
	prepareConfigValue,
	configValueEqual,
} from './immutable'
import { pinOwnerContext } from '../../context/owner-view'

type ConfigRecord = Record<string, unknown>
type ConfigEntry = { owner: PluginNodeAddress; config: Readonly<ConfigRecord> }
const EMPTY_CONFIG: Readonly<ConfigRecord> = Object.freeze(Object.create(null))

/** Immutable candidate fact whose object identity binds one validation result. */
export type PluginConfigValidationAuthority = Readonly<{
	schema: StandardSchemaV1
}>

export type PluginConfigRecordSnapshot = Readonly<{
	owner: PluginNodeAddress
	config: Readonly<ConfigRecord>
}>

/** Opaque revision-bound candidate awaiting durable persistence confirmation. */
export type StagedPluginConfigValidation = Readonly<{
	owner: PluginNodeAddress
	authority: PluginConfigValidationAuthority
	revision: number
	snapshot: Readonly<ConfigRecord>
}>

export class ConfigValidationPendingPersistenceError extends Error {
	override readonly name = 'ConfigValidationPendingPersistenceError'
	readonly code = 'config_validation_pending_persistence'
	constructor() {
		super('[ConfigService] Validated config is awaiting durable persistence confirmation.')
	}
}

/** One complete object config record per canonical Plugin node address. */
export class ConfigService {
	private readonly records = new Map<string, ConfigEntry>()
	private readonly validated = new Map<
		string,
		{
			rev: number
			// Only a live caller can present the same authority. Keep the value for revision comparisons.
			authority: WeakRef<PluginConfigValidationAuthority>
			snapshot: Readonly<ConfigRecord>
		}
	>()
	private readonly staged = new Map<
		string,
		{ ticket: StagedPluginConfigValidation; revision: number; snapshot: Readonly<ConfigRecord> }
	>()
	private readonly validating = new Map<
		string,
		{
			authority: PluginConfigValidationAuthority
			revision: number
			missingObjectDefault: unknown
			result: Promise<Readonly<ConfigRecord>>
		}[]
	>()
	private readonly revisions = new Map<string, number>()
	private readonly appliedRevisions = new Map<string, number>()
	private sequence = 0
	private readyState = true
	private readyTask: Promise<void> = Promise.resolve()

	constructor(public readonly ctx: PluxelContext) {
		pinOwnerContext(this, ctx)
	}

	get isReady(): boolean {
		return this.readyState
	}

	get ready(): Promise<void> {
		return this.readyTask
	}

	protected setReadyTask(task: Promise<void>): void {
		this.readyState = false
		this.readyTask = task.then((): void => {
			this.readyState = true
			return undefined
		})
	}

	protected assertConfigMutable(_action: string): void {}
	protected onConfigChanged(_owner: PluginNodeAddress): void {}

	protected replaceConfigRecords(next: readonly PluginConfigRecordSnapshot[]): void {
		const remaining = new Set(this.records.keys())
		for (const item of next) {
			const ownerKey = pluginNodeIndexKey(item.owner)
			remaining.delete(ownerKey)
			const source = item.config
			if (!source || typeof source !== 'object' || Array.isArray(source)) continue
			const snapshot = immutableConfigRecord(source)
			this.records.set(ownerKey, { owner: item.owner, config: snapshot })
			this.bump(ownerKey)
		}
		for (const key of remaining) {
			this.records.delete(key)
			this.revisions.delete(key)
			this.appliedRevisions.delete(key)
			this.validated.delete(key)
			this.staged.delete(key)
		}
	}

	getRawConfig<T extends object = ConfigRecord>(owner: PluginNodeAddress): Readonly<T> {
		const key = pluginNodeIndexKey(owner)
		const record = this.records.get(key)?.config
		if (!record) return EMPTY_CONFIG as T
		return exposeConfigRecord(record) as T
	}

	getConfigRevision(owner: PluginNodeAddress): number {
		return this.revisions.get(pluginNodeIndexKey(owner)) ?? 0
	}

	/** @internal Revision injected into the currently running Plugin generation. */
	getAppliedConfigRevision(owner: PluginNodeAddress): number | null {
		return this.appliedRevisions.get(pluginNodeIndexKey(owner)) ?? null
	}

	/** @internal Publish the exact desired revision used by a successfully started generation. */
	markConfigApplied(owner: PluginNodeAddress, revision: number): void {
		if (!Number.isSafeInteger(revision) || revision < 0) {
			throw new TypeError('[ConfigService] Applied config revision must be a non-negative integer.')
		}
		this.appliedRevisions.set(pluginNodeIndexKey(owner), revision)
	}

	/** @internal Clear applied state when no running generation owns it. */
	clearConfigApplied(owner: PluginNodeAddress): void {
		this.appliedRevisions.delete(pluginNodeIndexKey(owner))
	}

	getValidatedConfig<T extends object = ConfigRecord>(
		owner: PluginNodeAddress,
		authority: PluginConfigValidationAuthority,
	): Readonly<T> {
		const key = pluginNodeIndexKey(owner)
		const cached = this.validated.get(key)
		if (
			!cached ||
			cached.rev !== this.getConfigRevision(owner) ||
			cached.authority.deref() !== authority
		) {
			throw new Error('[ConfigService] Validated config is not ready for the Plugin node.')
		}
		return exposeConfigRecord(cached.snapshot) as T
	}

	tryGetValidatedConfig<T extends object = ConfigRecord>(
		owner: PluginNodeAddress,
		authority: PluginConfigValidationAuthority,
	): Readonly<T> | undefined {
		const cached = this.validated.get(pluginNodeIndexKey(owner))
		return cached?.rev === this.getConfigRevision(owner) && cached.authority.deref() === authority
			? (exposeConfigRecord(cached.snapshot) as T)
			: undefined
	}

	async ensureValidated(
		owner: PluginNodeAddress,
		authority: PluginConfigValidationAuthority,
		options: { missingObjectDefault?: unknown } = {},
	): Promise<Readonly<ConfigRecord>> {
		await this.ready
		const key = pluginNodeIndexKey(owner)
		const revision = this.getConfigRevision(owner)
		if (this.staged.get(key)?.revision === revision) {
			throw new ConfigValidationPendingPersistenceError()
		}
		const cached = this.validated.get(key)
		if (cached?.rev === revision && cached.authority.deref() === authority)
			return exposeConfigRecord(cached.snapshot)

		const active = this.validating.get(key) ?? []
		const fallback = options.missingObjectDefault
		const pending = active.find(
			(run) =>
				run.authority === authority &&
				run.revision === revision &&
				configValueEqual(run.missingObjectDefault, fallback),
		)
		if (pending) return exposeConfigRecord(await pending.result)
		const run = {
			authority,
			revision,
			missingObjectDefault: fallback,
			result: this.validateAndInstall(owner, authority, revision, fallback),
		}
		active.push(run)
		this.validating.set(key, active)
		try {
			return exposeConfigRecord(await run.result)
		} finally {
			active.splice(active.indexOf(run), 1)
			if (active.length === 0) this.validating.delete(key)
		}
	}

	private async validateAndInstall(
		owner: PluginNodeAddress,
		authority: PluginConfigValidationAuthority,
		revision: number,
		fallback: unknown,
	): Promise<Readonly<ConfigRecord>> {
		const raw = this.getRawConfig<ConfigRecord>(owner)
		const input = Object.keys(raw).length === 0 && fallback !== undefined ? fallback : raw
		const result = await safeParseStandardSchema(authority.schema, input)
		if (result.success === false) {
			const errors = groupConfigIssues(result.issues)
			throw new ConfigValidationError('Plugin config validation failed.', errors)
		}
		if (!result.output || typeof result.output !== 'object' || Array.isArray(result.output)) {
			throw new TypeError('[ConfigService] Plugin config schema must produce an object')
		}
		const output = immutableConfigRecord(result.output as ConfigRecord)
		await prepareConfigValue(output)
		return this.installValidatedConfig({
			owner,
			authority,
			expectedRevision: revision,
			value: output,
		})
	}

	/** Stage normalized desired data while keeping it unavailable to Core until flush succeeds. */
	stageValidatedConfig(input: {
		owner: PluginNodeAddress
		authority: PluginConfigValidationAuthority
		expectedRevision: number
		value: Readonly<ConfigRecord>
	}): StagedPluginConfigValidation {
		this.assertConfigMutable('stageValidatedConfig')
		const { owner, authority, expectedRevision } = input
		if (this.getConfigRevision(owner) !== expectedRevision) {
			throw new Error('[ConfigService] Config revision changed during validation.')
		}
		const snapshot = immutableConfigRecord(input.value)
		const key = pluginNodeIndexKey(owner)
		const ticket = Object.freeze({
			owner,
			authority,
			revision: ++this.sequence,
			snapshot: exposeConfigRecord(snapshot),
		})
		this.staged.set(key, { ticket, revision: expectedRevision, snapshot })
		this.onConfigChanged(owner)
		return ticket
	}

	/** Publish exactly the staged snapshot after its desired record is durably confirmed. */
	confirmValidatedConfig(ticket: StagedPluginConfigValidation): Readonly<ConfigRecord> {
		const key = pluginNodeIndexKey(ticket.owner)
		const staged = this.staged.get(key)
		if (staged?.ticket !== ticket || this.getConfigRevision(ticket.owner) !== staged.revision) {
			throw new Error('[ConfigService] Staged config validation is stale.')
		}
		this.staged.delete(key)
		this.records.set(key, { owner: ticket.owner, config: staged.snapshot })
		this.revisions.set(key, ticket.revision)
		this.validated.set(key, {
			rev: ticket.revision,
			authority: new WeakRef(ticket.authority),
			snapshot: staged.snapshot,
		})
		return exposeConfigRecord(staged.snapshot)
	}

	getConfigSnapshot(): { plugins: readonly PluginConfigRecordSnapshot[] } {
		return {
			plugins: [...this.records.values()].map(({ owner, config }) => ({
				owner,
				config: exposeConfigRecord(config),
			})),
		}
	}

	patchConfig<T extends object = ConfigRecord>(owner: PluginNodeAddress, patch: Partial<T>): void {
		this.assertConfigMutable('patchConfig')
		const ownerKey = pluginNodeIndexKey(owner)
		const current = this.records.get(ownerKey)
		const entry = current?.config ?? EMPTY_CONFIG
		const patchSnapshot = immutableConfigRecord(patch as ConfigRecord)
		const next = immutableConfigRecord({ ...entry, ...patchSnapshot })
		if (configValueEqual(entry, next)) return
		this.records.set(ownerKey, { owner, config: next })
		this.changed(owner, ownerKey)
	}

	unsetConfigKeys(owner: PluginNodeAddress, keys: readonly string[]): void {
		this.assertConfigMutable('unsetConfigKeys')
		const ownerKey = pluginNodeIndexKey(owner)
		const current = this.records.get(ownerKey)
		const entry = current?.config
		if (!entry) return
		const next: ConfigRecord = { ...entry }
		let changed = false
		for (const configKey of keys) {
			if (!Object.hasOwn(next, configKey)) continue
			delete next[configKey]
			changed = true
		}
		if (changed) {
			this.records.set(ownerKey, { owner: current.owner, config: immutableConfigRecord(next) })
			this.changed(owner, ownerKey)
		}
	}

	/** Delete the complete desired record for one Plugin node. */
	deleteConfig(owner: PluginNodeAddress): boolean {
		this.assertConfigMutable('deleteConfig')
		const key = pluginNodeIndexKey(owner)
		if (!this.records.delete(key)) return false
		this.validated.delete(key)
		this.staged.delete(key)
		this.revisions.delete(key)
		this.appliedRevisions.delete(key)
		this.onConfigChanged(owner)
		return true
	}

	batch(run: () => void): void {
		run()
	}

	/** Wait for backend writes. Core is memory-only; persistent subclasses define durability. */
	async flush(_options: { force?: boolean } = {}): Promise<void> {}

	protected replaceRecord(owner: PluginNodeAddress, value: Readonly<ConfigRecord>): void {
		const ownerKey = pluginNodeIndexKey(owner)
		this.records.set(ownerKey, { owner, config: immutableConfigRecord(value) })
		this.changed(owner, ownerKey)
	}

	private installValidatedConfig(input: {
		owner: PluginNodeAddress
		authority: PluginConfigValidationAuthority
		expectedRevision: number
		value: Readonly<ConfigRecord>
	}): Readonly<ConfigRecord> {
		const { owner, authority, expectedRevision, value } = input
		if (this.getConfigRevision(owner) !== expectedRevision) {
			throw new Error('[ConfigService] Config revision changed during validation.')
		}
		const snapshot = immutableConfigRecord(value)
		const key = pluginNodeIndexKey(owner)
		const previous = this.validated.get(key)?.snapshot ?? this.getRawConfig<ConfigRecord>(owner)
		if (!configValueEqual(previous, snapshot)) {
			this.revisions.set(key, ++this.sequence)
			this.onConfigChanged(owner)
		}
		this.validated.set(key, {
			rev: this.getConfigRevision(owner),
			authority: new WeakRef(authority),
			snapshot,
		})
		return exposeConfigRecord(snapshot)
	}

	private changed(owner: PluginNodeAddress, key: string): void {
		this.bump(key)
		this.onConfigChanged(owner)
	}

	private bump(key: string): void {
		this.revisions.set(key, ++this.sequence)
		this.validated.delete(key)
		this.staged.delete(key)
	}
}
