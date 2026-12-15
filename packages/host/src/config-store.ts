import {
	pluginNodeAddressEqual,
	pluginNodeIndexKey,
	type Context,
	type PluginConstructor,
	type PluginNodeAddress,
} from '@pluxel/core'
import {
	ConfigService,
	ConfigValidationError,
	groupConfigIssues,
	validateConfigRecord,
	type PluginConfigRecordSnapshot,
} from '@pluxel/core/services'
import {
	immutableConfigRecord,
	exposeConfigRecord,
	prepareConfigValue,
	configValueEqual,
	pluginNodePhysicalKey,
	hasConfigSecrets,
	requireVaultHost,
	type HostConfigSecret,
} from '@pluxel/core/internal'
import {
	DEPLOYMENT_FILENAME,
	DeploymentFile,
	type DeploymentDocument,
	type DeploymentObservation,
} from './deployment-document'
import { VaultError } from '@pluxel/core/vault'
import { ConfigMutationRejectedError } from './mutation'
import {
	composeConfigInput,
	configProvenance,
	mergeRecord,
	snapshotConfigInput,
	snapshotHostConfig,
	type ResolvedHostConfigOptions,
} from './config-records'
import { configLeafPaths, configHasPath, configPathContains, isConfigObject } from './config-paths'
import {
	assertResolvedHostStoreStorage,
	type ResolvedHostStoreStorageOptions,
} from './document-storage'
import type { HostInputMode } from './input-mode'
import type { HostPersistenceRetention } from './persistence'

import { declaredNodeInputs, validateInputBindingCandidates } from './input-bindings'
import {
	assertNoPlaintextSecrets,
	composeConfigSecrets,
	collectConfigSecretOrphans,
	configSecretChangeExists,
	noConfigSecrets,
	persistConfigSecrets,
	readConfigSecrets,
	redactConfig,
	requireWritableConfigVault,
	splitConfigEdit,
	type ConfigInputCandidate,
	type ConfigInputEdit,
	type ConfigSecretLayers,
} from './config-secrets'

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
	yamlChanged: boolean
	candidate?: ConfigInputCandidate
	desiredChanged: boolean
}>

export function configRevisionConflict(
	managedRevision: string,
	expected: string | undefined,
):
	| Readonly<{
			ok: false
			code: 'revision_conflict'
			state: 'unchanged'
			message: 'Managed config changed; refresh before editing.'
			managedRevision: string
	  }>
	| undefined {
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
	forceRefresh?: true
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
	private revisionId?: string
	private managedSequence = 0
	private readonly managedRevisions = new Map<string, number>()
	private readonly validatedInputs = new Map<string, Readonly<Record<string, unknown>>>()
	private readonly secrets = new Map<
		string,
		{ owner: PluginNodeAddress; authority: Validation['authority']; layers: ConfigSecretLayers }
	>()
	private readonly rejectedStartup = new Set<string>()
	private pending?: ManagedConfigTransaction
	private saving?: Promise<void>
	private disposed = false
	private closing?: Promise<void>
	private internalMutation = false
	private unsubscribe?: () => void
	private observing = false
	private observeAgain = false
	private observationTask?: Promise<void>
	readonly retention: HostPersistenceRetention

	constructor(
		ctx: Context,
		private readonly options: ResolvedHostConfigOptions = snapshotHostConfig(),
		private readonly documents: ResolvedHostStoreStorageOptions = {},
		private readonly deployment: DeploymentFile | undefined = documents.storage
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
	get isolateInvalidStartup(): boolean {
		return this.options.startupValidation === 'isolate'
	}
	recordStartupConfigRejection(owner: PluginNodeAddress): void {
		this.rejectedStartup.add(pluginNodeIndexKey(owner))
	}
	startupConfigRejected(owner: PluginNodeAddress): boolean {
		return this.rejectedStartup.has(pluginNodeIndexKey(owner))
	}
	get supportsExternalReload(): boolean {
		return typeof this.documents.storage?.subscribe === 'function'
	}
	// Only management reads need a random revision namespace. Module startup has no I/O.
	private get instance(): string {
		return (this.revisionId ??= crypto.randomUUID())
	}
	get managedRevision(): string {
		return `config:${this.instance}:${this.managedSequence}`
	}
	managedRevisionFor(owner: PluginNodeAddress): string {
		const key = pluginNodeIndexKey(owner)
		return `config:${this.instance}:${pluginNodePhysicalKey(owner)}:${this.managedRevisions.get(key) ?? 0}`
	}
	private configNotice(owner: PluginNodeAddress): ConfigRevisionNotice {
		return Object.freeze({
			managedRevision: this.managedRevisionFor(owner),
			desiredRevision: this.getConfigRevision(owner),
			appliedRevision: this.getAppliedConfigRevision(owner),
		})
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
				listener(repeat ? Object.freeze({ ...current, forceRefresh: true as const }) : current)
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
		return mergeRecord(
			undefined,
			declaredNodeInputs(this.options, owner)?.config ??
				this.declaredRecords.get(pluginNodeIndexKey(owner))?.config,
		)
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
			this.getDeclaredConfig(owner),
			managed ?? undefined,
			this.getMode(owner),
		)
	}
	override getRawConfig<T extends object = Record<string, unknown>>(
		owner: PluginNodeAddress,
	): Readonly<T> {
		return this.getRawInput(owner) as Readonly<T>
	}
	getRawInput(owner: PluginNodeAddress): Readonly<Record<string, unknown>> {
		return snapshotConfigInput(this.composeConfig(owner))
	}
	prepareDefinitions(plugins: readonly PluginConstructor[]): Promise<void> {
		return validateInputBindingCandidates(plugins, { config: this.options })
	}

	async resolveConfigInput(
		owner: PluginNodeAddress,
		authority: Validation['authority'],
		managed: Readonly<Record<string, unknown>> | null = this.getManagedInput(owner),
		snapshot = false,
	): Promise<{
		effective: Record<string, unknown>
		secrets: HostConfigSecret[]
		shadowedPaths: (readonly string[])[]
		layers: ConfigSecretLayers
	}> {
		const key = pluginNodeIndexKey(owner)
		const plain = this.composeConfig(owner, managed)
		if (!hasConfigSecrets(authority.schema)) {
			// A catalog replacement may have removed this node's last secret field.
			this.secrets.delete(key)
			return { effective: plain, secrets: [], shadowedPaths: [], layers: noConfigSecrets }
		}
		if (managed) {
			assertNoPlaintextSecrets(authority.schema, managed, managed)
			assertNoPlaintextSecrets(authority.schema, managed, plain)
		}
		const mode = this.getMode(owner)
		const layers = await readConfigSecrets(
			this.ctx,
			owner,
			authority.schema,
			mode,
			plain,
			declaredNodeInputs(this.options, owner)?.secrets ?? [],
		)
		this.secrets.set(key, { owner, authority, layers })
		if (layers.unavailable && !snapshot)
			throw new VaultError(
				'missing_identity',
				'Unlock the Vault to read saved configuration credentials.',
			)
		return { ...composeConfigSecrets(authority.schema, plain, mode, layers), layers }
	}

	secretViews(
		owner: PluginNodeAddress,
		options?: ConfigInputCandidate,
	): {
		secrets: readonly HostConfigSecret[]
		shadowedPaths: readonly (readonly string[])[]
	} {
		const state = this.secrets.get(pluginNodeIndexKey(owner))
		if (!state) return { secrets: [], shadowedPaths: [] }
		const { secrets, shadowedPaths } = composeConfigSecrets(
			state.authority.schema,
			options?.plain ?? this.composeConfig(owner),
			this.getMode(owner),
			options?.layers ?? state.layers,
		)
		return {
			secrets: Object.freeze(
				secrets.map((secret) =>
					Object.freeze({
						...secret,
						path: Object.freeze([...secret.path]),
						readonly: this.isReadonly || secret.readonly,
					}),
				),
			),
			shadowedPaths,
		}
	}

	redactOutput(
		owner: PluginNodeAddress,
		output: Readonly<Record<string, unknown>>,
		managed?: Readonly<Record<string, unknown>> | null,
	): Readonly<Record<string, unknown>> {
		const authority = this.secrets.get(pluginNodeIndexKey(owner))?.authority
		return authority
			? redactConfig(authority.schema, output, this.composeConfig(owner, managed))
			: output
	}

	async prepareConfigEdit(
		owner: PluginNodeAddress,
		authority: Validation['authority'],
		edited: ConfigInputEdit,
		write = true,
	): Promise<ConfigInputCandidate> {
		const current = this.getManagedInput(owner)
		const { layers } = await this.resolveConfigInput(owner, authority, current, !write)
		if (layers === noConfigSecrets) {
			const plain = this.composeConfig(owner, edited.managed)
			return {
				managed: edited.managed,
				plain,
				effective: plain,
				layers,
				change: { before: layers.saved, after: layers.saved },
			}
		}
		const result = await splitConfigEdit({
			schema: authority.schema,
			declared: this.getDeclaredConfig(owner),
			mode: this.getMode(owner),
			current,
			edited,
			layers,
		})
		if (write && configSecretChangeExists(result.change)) {
			requireWritableConfigVault(layers, this.getMode(owner))
		}
		return result
	}

	observeVaultUnlock(
		refresh: (
			nodes: readonly { owner: PluginNodeAddress; authority: Validation['authority'] }[],
		) => void,
	): void {
		const vault = requireVaultHost(this.ctx.root)
		this.ctx.effects.defer(
			vault.admin.onUnlock(() => {
				if (this.disposed) return
				const locked = [...this.secrets.values()].flatMap(({ owner, authority, layers }) =>
					layers.unavailable ? [{ owner, authority }] : [],
				)
				if (locked.length > 0) refresh(locked)
			}),
		)
	}

	matchesValidatedInput(
		owner: PluginNodeAddress,
		authority: Validation['authority'],
		effective: Readonly<Record<string, unknown>>,
	): boolean {
		return (
			!!this.tryGetValidatedConfig(owner, authority) &&
			configValueEqual(this.validatedInputs.get(pluginNodeIndexKey(owner)), effective)
		)
	}

	/** Cache against effective input AND immutable definition facts, never schema output as input. */
	async validateEffective(
		owner: PluginNodeAddress,
		authority: Validation['authority'],
		effective: Readonly<Record<string, unknown>>,
	): Promise<
		| { ok: true; output: Readonly<Record<string, unknown>> }
		| { ok: false; errors: ReturnType<typeof groupConfigIssues> }
	> {
		await prepareConfigValue(effective)
		const cached = this.tryGetValidatedConfig(owner, authority)
		if (cached && configValueEqual(this.validatedInputs.get(pluginNodeIndexKey(owner)), effective))
			return { ok: true as const, output: cached }
		const result = await validateConfigRecord(authority.schema, effective)
		if (result.ok === true || !hasConfigSecrets(authority.schema)) return result
		return {
			ok: false as const,
			errors: groupConfigIssues(
				Object.values(result.errors)
					.flatMap((fields) => Object.values(fields).flat())
					.map(({ path }) => ({
						path,
						message: 'Value does not satisfy the configuration schema.',
					})),
			),
		}
	}
	override async ensureValidated(
		owner: PluginNodeAddress,
		authority: Validation['authority'],
		options: { missingObjectDefault?: unknown; effective?: Readonly<Record<string, unknown>> } = {},
	): Promise<Readonly<Record<string, unknown>>> {
		await this.ready
		let effective = options.effective
		if (effective === undefined) {
			const resolved = await this.resolveConfigInput(owner, authority)
			effective = resolved.effective
		}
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
			this.rejectedStartup.delete(pluginNodeIndexKey(validation.owner))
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
		return describeConfigSources({
			owner,
			declared: this.getDeclaredConfig(owner),
			managed,
			mode: this.getMode(owner),
			bindings:
				declaredNodeInputs(this.options, owner)?.sources ?? configProvenance(this.options).sources,
			readonly: this.isReadonly,
			savedKind: this.documents.storage ? 'saved' : 'memory',
			effective: this.composeConfig(owner, managed),
		})
	}
	getShadowedPaths(
		owner: PluginNodeAddress,
		managed: Readonly<Record<string, unknown>> | null = this.getManagedInput(owner),
	): readonly (readonly string[])[] {
		return shadowedConfigPaths(managed, this.getDeclaredConfig(owner), this.getMode(owner))
	}
	assertManagedMutation(): void {
		const action = 'config mutation'
		if (!this.isReady)
			throw new Error(`[ConfigService] ${action} requires a successfully loaded config document.`)
		if (this.disposed) throw new Error(`[ConfigService] ${action} is disabled after dispose.`)
		if (this.isReadonly) throw new ConfigMutationRejectedError(action)
	}
	protected override assertConfigMutable(_action: string): void {
		if (!this.internalMutation)
			throw new TypeError(
				'[HostConfigStore] Use host.config.patch/reset for raw input transactions.',
			)
	}
	stageManagedConfig(
		input: Validation & {
			managed: Readonly<Record<string, unknown>> | null
			candidate?: ConfigInputCandidate
		},
	): ManagedConfigTransaction {
		this.assertManagedMutation()
		if (this.pending) throw new Error('[HostConfigStore] Another raw config transaction is pending')
		const managed = input.managed === null ? null : snapshotConfigInput(input.managed)
		const effective = snapshotConfigInput(
			input.candidate?.effective ?? this.composeConfig(input.owner, managed),
		)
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
			yamlChanged: !configValueEqual(current, managed),
			changed:
				!configValueEqual(current, managed) ||
				(input.candidate !== undefined && configSecretChangeExists(input.candidate.change)),
			candidate: input.candidate,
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
			: this.getValidatedConfig(transaction.validation.owner, transaction.validation.authority)
		if (transaction.yamlChanged) {
			this.setManaged(
				replaceManaged(this.managed, transaction.validation.owner, transaction.managed),
				true,
			)
		}
		if (transaction.candidate) {
			const key = pluginNodeIndexKey(transaction.validation.owner)
			const state = this.secrets.get(key)
			if (state) state.layers = transaction.candidate.layers
			if (configSecretChangeExists(transaction.candidate.change))
				this.managedRevisions.set(key, ++this.managedSequence)
		}
		this.pending = undefined
		return output
	}
	discardManagedConfig(transaction: ManagedConfigTransaction): void {
		if (this.pending === transaction) this.pending = undefined
	}
	override async flush(): Promise<void> {
		if (this.saving) await this.saving
		const pending = this.pending
		if (!pending?.changed) return
		const {
			validation: { owner },
			managed,
			candidate,
			yamlChanged,
		} = pending
		if (candidate) {
			await persistConfigSecrets(
				this.ctx,
				owner,
				candidate.change,
				() => this.write(owner, managed),
				yamlChanged,
			)
		} else if (yamlChanged) {
			await this.write(owner, managed)
		}
	}
	async collectConfigOrphans(
		owner: PluginNodeAddress,
		authority: Validation['authority'],
		managed: Readonly<Record<string, unknown>> | null,
	): Promise<void> {
		const key = pluginNodeIndexKey(owner)
		const state = this.secrets.get(key)
		if (!state?.layers.writable || state.layers.saved.size === 0) return
		const { layers } = state
		const change = collectConfigSecretOrphans(
			authority.schema,
			this.composeConfig(owner, managed),
			layers,
		)
		if (!configSecretChangeExists(change)) return
		await persistConfigSecrets(this.ctx, owner, change, async (): Promise<void> => undefined, false)
		state.layers = { ...layers, saved: change.after }
		this.managedRevisions.set(key, ++this.managedSequence)
		this.notifyConfig(owner)
	}

	async flushForkConfig<T>(
		transaction: ManagedConfigTransaction,
		commit: () => Promise<T>,
	): Promise<T> {
		if (!transaction.candidate) return commit()
		let result!: T
		await persistConfigSecrets(
			this.ctx,
			transaction.validation.owner,
			transaction.candidate.change,
			async () => {
				result = await commit()
			},
			true,
		)
		return result
	}

	async checkForkSecretRemoval(owner: PluginNodeAddress): Promise<ConfigSecretLayers> {
		const layers = await readConfigSecrets(this.ctx, owner, undefined, 'saved-first', {}, [])
		if (layers.unavailable || layers.saved.size > 0)
			requireWritableConfigVault(layers, 'saved-first')
		return layers
	}

	async removeForkSecrets<T>(owner: PluginNodeAddress, commit: () => Promise<T>): Promise<T> {
		const { saved } = await this.checkForkSecretRemoval(owner)
		if (saved.size === 0) return commit()
		let result!: T
		await persistConfigSecrets(
			this.ctx,
			owner,
			{ before: saved, after: new Map() },
			async () => {
				result = await commit()
			},
			true,
		)
		this.managedRevisions.set(pluginNodeIndexKey(owner), ++this.managedSequence)
		this.notifyConfig(owner)
		return result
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
	/** Called by the graph commit that atomically removed the fork's saved config and intent. */
	confirmConfigRemoval(owner: PluginNodeAddress): void {
		this.setManaged(replaceManaged(this.managed, owner, null), true)
		this.internalMutation = true
		try {
			super.deleteConfig(owner)
			this.validatedInputs.delete(pluginNodeIndexKey(owner))
			this.secrets.delete(pluginNodeIndexKey(owner))
			this.notifyConfig(owner)
		} finally {
			this.internalMutation = false
		}
	}
	private setManaged(records: readonly PluginConfigRecordSnapshot[], trackChanges = false): void {
		const previous = this.managedIndex
		this.managed = records
		this.managedIndex = new Map(records.map((record) => [pluginNodeIndexKey(record.owner), record]))
		if (!trackChanges) return
		const changed = new Set([...previous.keys(), ...this.managedIndex.keys()])
		for (const key of changed) {
			if (!configValueEqual(previous.get(key)?.config, this.managedIndex.get(key)?.config))
				this.managedRevisions.set(key, ++this.managedSequence)
		}
	}
	private async load(): Promise<void> {
		const doc = await this.deployment!.loaded()
		await prepareConfigValue(doc.records)
		this.setManaged(doc.records)
	}
	get observation(): DeploymentObservation {
		return this.deployment?.observation ?? { state: 'session' }
	}
	rejectExternal(error: unknown): void {
		this.deployment?.reject(error)
	}
	observe(reload: () => Promise<unknown>): Promise<void> {
		if (!this.documents.storage) return Promise.resolve()
		this.observing = true
		const notify = (): Promise<void> | undefined => {
			if (!this.observing) return undefined
			this.observeAgain = true
			return (this.observationTask ??= (async () => {
				try {
					while (this.observing && this.observeAgain) {
						this.observeAgain = false
						try {
							await Promise.resolve().then(reload)
						} catch (error) {
							if (this.observing)
								this.ctx.logger.error('ConfigService external reload failed', { error })
						}
					}
				} finally {
					this.observationTask = undefined
				}
			})())
		}
		this.unsubscribe = this.documents.storage.subscribe?.(notify, {
			key: DEPLOYMENT_FILENAME,
			onError: notify,
		})
		return notify() ?? Promise.resolve()
	}
	stopObserving(): void {
		this.observing = false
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
	async readExternal(
		explicit: boolean,
		initial: boolean,
		expectedRevision?: string,
	): Promise<(DeploymentDocument & { readonly text: string | undefined }) | undefined> {
		if (this.disposed || !this.deployment) return undefined
		return initial
			? this.deployment.loaded()
			: this.deployment.readExternal(explicit, expectedRevision)
	}
	previewPendingDeployment(): ReturnType<DeploymentFile['previewPendingDeployment']> | undefined {
		return this.deployment?.previewPendingDeployment()
	}
	async assertExternalCurrent(
		document: DeploymentDocument & { text: string | undefined },
	): Promise<void> {
		await this.deployment?.assertCurrent(document)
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
		if (!this.matchesManaged(document.records)) this.setManaged(document.records, true)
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
			await this.observationTask
			if (this.saving) await this.saving
		})())
	}
}
export function describeConfigSources(input: {
	owner: PluginNodeAddress
	declared?: Readonly<Record<string, unknown>>
	managed: Readonly<Record<string, unknown>> | null
	mode: HostInputMode
	readonly: boolean
	savedKind: 'saved' | 'memory'
	bindings: ReturnType<typeof configProvenance>['sources']
	effective: Readonly<Record<string, unknown>>
}): readonly HostConfigSource[] {
	const { owner, declared, managed, mode, savedKind, bindings, effective } = input
	const facts = bindings.filter((source) => pluginNodeAddressEqual(source.owner, owner))
	return Object.freeze(
		configLeafPaths(effective).map((path) => {
			const fromSaved =
				mode !== 'declared-only' &&
				configHasPath(managed ?? {}, path) &&
				(mode === 'saved-first' || !configHasPath(declared ?? {}, path))
			const source = fromSaved
				? undefined
				: facts.findLast((fact) => configPathContains(fact.path, path))
			return Object.freeze({
				owner,
				path: Object.freeze(path),
				kind: fromSaved ? savedKind : (source?.kind ?? 'declaration'),
				readonly: input.readonly,
				...(source ? { name: source.name } : {}),
			})
		}),
	)
}

export function shadowedConfigPaths(
	managed: Readonly<Record<string, unknown>> | null,
	declared: Readonly<Record<string, unknown>> | undefined,
	mode: HostInputMode,
): readonly (readonly string[])[] {
	if (!managed || mode === 'saved-first') return Object.freeze([])
	const paths = configLeafPaths(managed)
	const shadowed =
		mode === 'declared-only' ? paths : paths.filter((path) => declarationCoversPath(declared, path))
	return Object.freeze(shadowed.map((path) => Object.freeze(path)))
}

function declarationCoversPath(
	declared: Readonly<Record<string, unknown>> | undefined,
	path: readonly string[],
): boolean {
	if (!declared) return false
	let value: unknown = declared
	for (const key of path) {
		// An atomic declaration replaces the entire saved subtree at this prefix.
		if (!isConfigObject(value)) return true
		if (!Object.hasOwn(value, key)) return false
		value = value[key]
	}
	return true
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
