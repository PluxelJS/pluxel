import {
	pluginNodeAddressEqual,
	pluginNodeIndexKey,
	type Context,
	type PluginNodeAddress,
} from '@pluxel/core'
import {
	ConfigService,
	ConfigValidationError,
	validateConfigRecord,
	type PluginConfigRecordSnapshot,
} from '@pluxel/core/services'
import {
	immutableConfigRecord,
	exposeConfigRecord,
	prepareConfigValue,
	configValueEqual,
} from '@pluxel/core/internal'
import {
	DEPLOYMENT_FILENAME,
	DeploymentFile,
	type DeploymentDocument,
	type DeploymentObservation,
	type VaultInventoryRecord,
} from './deployment-document'
import { ConfigMutationRejectedError } from './mutation'
import {
	composeConfigInput,
	configProvenance,
	mergeRecord,
	snapshotConfigInput,
	snapshotHostConfig,
	type ResolvedHostConfigOptions,
} from './config-records'
import {
	configLeafPaths,
	configHasPath,
	configPathContains,
	configPathsOverlap,
} from './config-paths'
import {
	assertResolvedHostStoreStorage,
	type ResolvedHostStoreStorageOptions,
} from './document-storage'
import type { HostInputMode } from './input-mode'
import type { HostPersistenceRetention } from './persistence'

export type HostConfigSource = Readonly<{
	owner: PluginNodeAddress
	path: readonly string[]
	kind: 'declaration' | 'file' | 'saved' | 'memory' | 'env'
	readonly: boolean
	name?: string
}>
type Validation = Parameters<ConfigService['stageValidatedConfig']>[0]
export type ManagedConfigTransaction = Readonly<{
	validation: Validation
	managed: Readonly<Record<string, unknown>> | null
	effective: Readonly<Record<string, unknown>>
	changed: boolean
	desiredChanged: boolean
}>

export function configRevisionConflict(managedRevision: string, expected: string | undefined) {
	if (expected === undefined || expected === managedRevision) return undefined
	return {
		ok: false,
		code: 'revision_conflict',
		state: 'unchanged',
		message: 'Managed config changed; refresh before editing.',
		managedRevision,
	} as const
}

export type ConfigRevisionNotice = Readonly<{
	managedRevision: string
	desiredRevision: number
	appliedRevision: number | null
}>
type ConfigObservers = {
	listeners: Set<(notice: ConfigRevisionNotice) => void>
	last: ConfigRevisionNotice
}

/** Host owns raw inputs; Core owns the sole validated output and generation revisions. */
export class HostConfigStore extends ConfigService {
	private readonly observers = new Map<string, ConfigObservers>()
	private managedIndex = new Map<string, PluginConfigRecordSnapshot>()
	private readonly declaredRecords: ReadonlyMap<
		string,
		ResolvedHostConfigOptions['records'][number]
	>
	private managed: readonly PluginConfigRecordSnapshot[] = []
	private readonly instance = crypto.randomUUID()
	private managedSequence = 0
	private readonly validatedInputs = new Map<string, Readonly<Record<string, unknown>>>()
	private pending?: ManagedConfigTransaction
	private saving?: Promise<void>
	private disposed = false
	private closing?: Promise<void>
	private internalMutation = false
	private unsubscribe?: () => void
	readonly retention: HostPersistenceRetention

	constructor(
		ctx: Context,
		private readonly options: ResolvedHostConfigOptions = snapshotHostConfig(),
		private readonly documents: ResolvedHostStoreStorageOptions = {},
		private readonly deployment = documents.storage
			? new DeploymentFile(documents.storage)
			: undefined,
	) {
		super(ctx)
		assertResolvedHostStoreStorage(documents)
		this.declaredRecords = new Map(
			options.records.map((record) => [pluginNodeIndexKey(record.owner), record]),
		)
		this.retention = documents.retention ?? (documents.storage ? 'unknown' : 'session')
		if (documents.storage) this.setReadyTask(this.load())
		ctx.effects.defer(() => this.dispose(), { tag: 'HostConfigStore' })
	}
	get isReadonly(): boolean {
		return this.documents.readOnly ?? false
	}
	get supportsExternalReload(): boolean {
		return typeof this.documents.storage?.subscribe === 'function'
	}
	get managedRevision(): string {
		return `config:${this.instance}:${this.managedSequence}`
	}
	private configNotice(owner: PluginNodeAddress): ConfigRevisionNotice {
		return Object.freeze({
			managedRevision: this.managedRevision,
			desiredRevision: this.getConfigRevision(owner),
			appliedRevision: this.getAppliedConfigRevision(owner),
		})
	}
	isConfigObserved(owner: PluginNodeAddress): boolean {
		return this.observers.has(pluginNodeIndexKey(owner))
	}
	observeConfig(
		owner: PluginNodeAddress,
		listener: (notice: ConfigRevisionNotice) => void,
	): () => void {
		const key = pluginNodeIndexKey(owner)
		const initial = this.configNotice(owner)
		const group = this.observers.get(key) ?? { listeners: new Set(), last: initial }
		const unsubscribe = () => {
			group.listeners.delete(listener)
			if (group.listeners.size === 0) this.observers.delete(key)
		}
		group.listeners.add(listener)
		this.observers.set(key, group)
		try {
			listener(initial)
		} catch (error) {
			unsubscribe()
			throw error
		}
		return unsubscribe
	}
	notifyConfig(owner: PluginNodeAddress, repeat = false): void {
		const group = this.observers.get(pluginNodeIndexKey(owner))
		if (!group) return
		const current = this.configNotice(owner)
		if (
			!repeat &&
			group.last.managedRevision === current.managedRevision &&
			group.last.desiredRevision === current.desiredRevision &&
			group.last.appliedRevision === current.appliedRevision
		)
			return
		group.last = current
		for (const listener of group.listeners) {
			try {
				listener(current)
			} catch (error) {
				this.ctx.logger.error('Config revision observer failed', { error })
			}
		}
	}
	override markConfigApplied(owner: PluginNodeAddress, revision: number): void {
		super.markConfigApplied(owner, revision)
		this.notifyConfig(owner)
	}
	override clearConfigApplied(owner: PluginNodeAddress): void {
		super.clearConfigApplied(owner)
		this.notifyConfig(owner)
	}
	getMode(owner: PluginNodeAddress): HostInputMode {
		return this.declaredRecords.get(pluginNodeIndexKey(owner))?.mode ?? this.options.mode
	}
	getDeclaredConfig(owner: PluginNodeAddress): Record<string, unknown> {
		return mergeRecord(undefined, this.declaredRecords.get(pluginNodeIndexKey(owner))?.config)
	}
	getManagedRecords(): readonly PluginConfigRecordSnapshot[] {
		return this.managed.map(({ owner, config }) => ({ owner, config: exposeConfigRecord(config) }))
	}
	getManagedInput(owner: PluginNodeAddress): Readonly<Record<string, unknown>> | null {
		const record = this.managedIndex.get(pluginNodeIndexKey(owner))?.config
		return record ? exposeConfigRecord(record) : null
	}
	getManagedConfig(owner: PluginNodeAddress): Record<string, unknown> {
		return mergeRecord(undefined, this.getManagedInput(owner) ?? undefined)
	}
	composeConfig(
		owner: PluginNodeAddress,
		managed: Readonly<Record<string, unknown>> | null = this.getManagedInput(owner),
	): Record<string, unknown> {
		return composeConfigInput(
			this.declaredRecords.get(pluginNodeIndexKey(owner))?.config,
			managed ?? undefined,
			this.getMode(owner),
		)
	}
	override getRawConfig<T extends object = Record<string, unknown>>(
		owner: PluginNodeAddress,
	): Readonly<T> {
		return (
			this.validatedInputs.has(pluginNodeIndexKey(owner))
				? super.getRawConfig(owner)
				: snapshotConfigInput(this.composeConfig(owner))
		) as Readonly<T>
	}
	/** Cache against effective input AND immutable definition facts, never schema output as input. */
	async validateEffective(
		owner: PluginNodeAddress,
		authority: Validation['authority'],
		effective: Readonly<Record<string, unknown>>,
	) {
		await prepareConfigValue(effective)
		const cached = this.tryGetValidatedConfig(owner, authority)
		if (cached && configValueEqual(this.validatedInputs.get(pluginNodeIndexKey(owner)), effective))
			return { ok: true as const, output: cached }
		return validateConfigRecord(authority.schema, effective)
	}
	override async ensureValidated(
		owner: PluginNodeAddress,
		authority: Validation['authority'],
		_options: { missingObjectDefault?: unknown } = {},
	): Promise<Readonly<Record<string, unknown>>> {
		await this.ready
		const effective = this.composeConfig(owner)
		const result = await this.validateEffective(owner, authority, effective)
		if (result.ok === false)
			throw new ConfigValidationError('Plugin config validation failed.', result.errors)
		if (
			this.tryGetValidatedConfig(owner, authority) &&
			configValueEqual(this.validatedInputs.get(pluginNodeIndexKey(owner)), effective)
		)
			return result.output
		const output = this.publish(
			{ owner, authority, expectedRevision: this.getConfigRevision(owner), value: result.output },
			effective,
		)
		this.notifyConfig(owner)
		return output
	}
	private publish(
		validation: Validation,
		effective: Readonly<Record<string, unknown>>,
	): Readonly<Record<string, unknown>> {
		this.internalMutation = true
		try {
			const ticket = super.stageValidatedConfig(validation)
			const result = super.confirmValidatedConfig(ticket)
			this.validatedInputs.set(
				pluginNodeIndexKey(validation.owner),
				immutableConfigRecord(effective),
			)
			return result
		} finally {
			this.internalMutation = false
		}
	}
	getConfigSources(
		owner: PluginNodeAddress,
		managed: Readonly<Record<string, unknown>> | null = this.getManagedInput(owner),
	): readonly HostConfigSource[] {
		const mode = this.getMode(owner)
		const declared = this.getDeclaredConfig(owner)
		const effective = this.composeConfig(owner, managed)
		const facts = configProvenance(this.options).sources.filter((source) =>
			pluginNodeAddressEqual(source.owner, owner),
		)
		return Object.freeze(
			configLeafPaths(effective).map((path) => {
				const fromSaved =
					mode !== 'declared-only' &&
					configHasPath(managed ?? {}, path) &&
					(mode === 'saved-first' || !configHasPath(declared, path))
				const source = fromSaved
					? undefined
					: facts.toReversed().find((fact) => configPathContains(fact.path, path))
				return Object.freeze({
					owner,
					path: Object.freeze(path),
					kind: fromSaved
						? this.documents.storage
							? ('saved' as const)
							: ('memory' as const)
						: (source?.kind ?? ('declaration' as const)),
					readonly: this.isReadonly,
					...(source ? { name: source.name } : {}),
				})
			}),
		)
	}
	getShadowedPaths(
		owner: PluginNodeAddress,
		managed: Readonly<Record<string, unknown>> | null = this.getManagedInput(owner),
	): readonly (readonly string[])[] {
		const sources = this.getConfigSources(owner, managed)
		return Object.freeze(
			configLeafPaths(managed ?? {})
				.filter(
					(path) =>
						!sources.some(
							(source) =>
								['saved', 'memory'].includes(source.kind) && configPathsOverlap(source.path, path),
						),
				)
				.map((path) => Object.freeze(path)),
		)
	}
	assertManagedMutation(): void {
		this.assertConfigMutable('config mutation')
	}
	protected override assertConfigMutable(action: string): void {
		if (this.internalMutation) return
		if (!this.isReady)
			throw new Error(`[ConfigService] ${action} requires a successfully loaded config document.`)
		if (this.disposed) throw new Error(`[ConfigService] ${action} is disabled after dispose.`)
		if (this.isReadonly) throw new ConfigMutationRejectedError(action)
	}
	stageManagedConfig(
		input: Validation & { managed: Readonly<Record<string, unknown>> | null },
	): ManagedConfigTransaction {
		this.assertManagedMutation()
		if (this.pending) throw new Error('[HostConfigStore] Another raw config transaction is pending')
		const managed = input.managed === null ? null : snapshotConfigInput(input.managed)
		const effective = snapshotConfigInput(this.composeConfig(input.owner, managed))
		const current = this.getManagedInput(input.owner)
		const transaction = Object.freeze({
			validation: {
				owner: input.owner,
				authority: input.authority,
				expectedRevision: input.expectedRevision,
				value: immutableConfigRecord(input.value),
			},
			managed,
			effective,
			changed: !configValueEqual(current, managed),
			desiredChanged:
				!this.tryGetValidatedConfig(input.owner, input.authority) ||
				!configValueEqual(this.validatedInputs.get(pluginNodeIndexKey(input.owner)), effective),
		})
		this.pending = transaction
		return transaction
	}
	confirmManagedConfig(transaction: ManagedConfigTransaction): Readonly<Record<string, unknown>> {
		if (this.pending !== transaction)
			throw new Error('[HostConfigStore] Raw config transaction is stale')
		const output = transaction.desiredChanged
			? this.publish(transaction.validation, transaction.effective)
			: this.getRawConfig(transaction.validation.owner)
		if (transaction.changed) {
			this.setManaged(
				replaceManaged(this.managed, transaction.validation.owner, transaction.managed),
			)
			this.managedSequence++
		}
		this.pending = undefined
		return output
	}
	discardManagedConfig(transaction: ManagedConfigTransaction): void {
		if (this.pending === transaction) this.pending = undefined
	}
	override async flush(): Promise<void> {
		if (this.saving) await this.saving
		if (!this.pending?.changed || !this.documents.storage) return
		await this.write(this.pending.validation.owner, this.pending.managed)
	}
	private async write(
		owner: PluginNodeAddress,
		config: Readonly<Record<string, unknown>> | null,
	): Promise<void> {
		if (!this.deployment) return
		const task = this.deployment.writeConfig(owner, config)
		this.saving = task
		try {
			await task
		} finally {
			if (this.saving === task) this.saving = undefined
		}
	}
	async deleteManagedConfig(owner: PluginNodeAddress): Promise<void> {
		this.assertManagedMutation()
		if (this.getManagedInput(owner) === null) return
		const next = replaceManaged(this.managed, owner, null)
		await this.write(owner, null)
		this.setManaged(next)
		this.managedSequence++
		this.internalMutation = true
		try {
			super.deleteConfig(owner)
			this.validatedInputs.delete(pluginNodeIndexKey(owner))
			this.notifyConfig(owner)
		} finally {
			this.internalMutation = false
		}
	}
	override stageValidatedConfig(_input: Validation): never {
		this.assertManagedMutation()
		throw new TypeError('[HostConfigStore] Use host.config.patch/reset for raw input transactions.')
	}
	override patchConfig<T extends object = Record<string, unknown>>(
		_owner: PluginNodeAddress,
		_patch: Partial<T>,
	): never {
		this.assertManagedMutation()
		throw new TypeError('[HostConfigStore] Use host.config.patch/reset for raw input transactions.')
	}
	override unsetConfigKeys(_owner: PluginNodeAddress, _keys: readonly string[]): never {
		this.assertManagedMutation()
		throw new TypeError('[HostConfigStore] Use host.config.patch/reset for raw input transactions.')
	}
	override deleteConfig(_owner: PluginNodeAddress): never {
		this.assertManagedMutation()
		throw new TypeError('[HostConfigStore] Use host.config.reset for raw input transactions.')
	}
	private setManaged(records: readonly PluginConfigRecordSnapshot[]) {
		this.managed = records
		this.managedIndex = new Map(records.map((record) => [pluginNodeIndexKey(record.owner), record]))
	}
	private async load(): Promise<void> {
		const doc = await this.deployment!.loaded()
		await prepareConfigValue(doc.records)
		this.setManaged(doc.records)
	}
	get observation(): DeploymentObservation {
		return this.deployment?.observation ?? { state: 'session' }
	}
	rejectExternal(error: unknown) {
		this.deployment?.reject(error)
	}
	async writeVaultInventory(rows: readonly VaultInventoryRecord[]) {
		if (this.isReadonly || !this.deployment) throw new ConfigMutationRejectedError('vaultInventory')
		await this.deployment.writeInventory(rows)
	}
	async observe(reload: () => Promise<void>): Promise<void> {
		if (!this.documents.storage) return
		const observe = async () => {
			if (this.disposed) return
			try {
				await reload()
			} catch (error) {
				if (!this.disposed) this.ctx.logger.error('ConfigService external reload failed', { error })
			}
		}
		const notify = () => {
			void observe()
		}
		this.unsubscribe = this.documents.storage.subscribe?.(notify, {
			key: DEPLOYMENT_FILENAME,
			onError: notify,
		})
		await observe()
	}
	stopObserving(): void {
		this.unsubscribe?.()
		this.unsubscribe = undefined
	}
	matchesManaged(records: readonly PluginConfigRecordSnapshot[]): boolean {
		return (
			records.length === this.managedIndex.size &&
			records.every((record) =>
				configValueEqual(
					this.managedIndex.get(pluginNodeIndexKey(record.owner))?.config,
					record.config,
				),
			)
		)
	}
	async readExternal(explicit: boolean, initial: boolean) {
		if (this.disposed || !this.deployment) return undefined
		return initial ? this.deployment.loaded() : this.deployment.readExternal(explicit)
	}
	acceptExternal(
		document: DeploymentDocument & { text: string | undefined },
		validated: readonly (Validation & { effective: Readonly<Record<string, unknown>> })[],
	): readonly {
		owner: PluginNodeAddress
		snapshot: Readonly<Record<string, unknown>>
		revision: number
	}[] {
		const updates = validated.map((entry) => ({
			owner: entry.owner,
			snapshot: this.publish(entry, entry.effective),
			revision: this.getConfigRevision(entry.owner),
		}))
		if (!this.matchesManaged(document.records)) {
			this.setManaged(document.records)
			this.managedSequence++
		}
		this.deployment?.confirm(document)
		return updates
	}
	dispose(): Promise<void> {
		return (this.closing ??= (async () => {
			this.disposed = true
			this.observers.clear()
			this.stopObserving()
			try {
				await this.ready
			} catch {
				/* preparation owns the original failure */
			}
			if (this.saving) await this.saving
		})())
	}
}
function replaceManaged(
	records: readonly PluginConfigRecordSnapshot[],
	owner: PluginNodeAddress,
	config: Readonly<Record<string, unknown>> | null,
): readonly PluginConfigRecordSnapshot[] {
	return Object.freeze([
		...records.filter((record) => !pluginNodeAddressEqual(record.owner, owner)),
		...(config === null ? [] : [Object.freeze({ owner, config })]),
	])
}
