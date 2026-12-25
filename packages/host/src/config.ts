import { VaultError } from '@pluxel/core/vault'
import {
	assertNoPlaintextSecrets,
	type ConfigInputCandidate,
	type ConfigInputEdit,
} from './config-secrets'
import { DeploymentEditError, DeploymentRevisionConflict } from './document-storage'
import {
	formatPluginDefinitionReference,
	formatPluginNodeReference,
	parsePluginNodeAddress,
	pluginNodeIndexKey,
	type CommitSummary,
	type Context,
	type PluginNodeAddress,
	type PluginNodeTarget,
	type PluginConstructor,
	type ConfigSnapshot,
	type ConfigApplyFailure,
	type PluginConfigChange,
	type PluginOwnConfigResult,
} from '@pluxel/core'
import {
	notifyRunningPluginConfigUpdate,
	requireConfigService,
	requirePluginService,
	immutableConfigRecord,
	configValueEqual,
	prepareConfigValue,
	resolveNodeTarget,
	type PluginConfigAccess,
	type PluginConfigOperation,
	type PluginTargetConfigInput,
	type PluginTargetConfigOutput,
	hasConfigSecrets,
} from '@pluxel/core/internal'
import type { PluginControlDescriptorData } from '@pluxel/core/internal/control-manifest'
import {
	ConfigValidationError,
	groupConfigIssues,
	type ConfigValidationErrors as CoreConfigValidationErrors,
} from '@pluxel/core/services'
import {
	assertPluginControlContract,
	PluginControlError,
	pluginCatalogEntry,
	type PluginCatalogSnapshot,
} from './catalog'
import type {
	HostOperationOptions,
	HostPluginGraphExclusiveSession,
	PluginApplyReport,
} from './coordinator'
import {
	HOST_EXECUTION_POLICY_FIELDS,
	type HostPolicyField,
	type HostPolicyInput,
	type HostGraphPolicySnapshot,
} from './policy'
import { availablePluginCatalogEntry, listForkIds } from './state-helpers'
import { changedPolicyFields, hostPolicyInputEqual } from './policy-equality'
import { requireHostPolicyStore, requirePluginHostCoordinator } from './install'
import {
	configRevisionConflict,
	type HostConfigStore,
	type HostConfigSource,
	type ConfigRevisionNotice,
} from './config-store'
import { assertDataObject, changeConfigInput, snapshotConfigInput } from './config-records'
import type { HostInputMode } from './input-mode'
import type { HostPersistenceResult } from './persistence'
import { assertConfigPaths, isConfigObject } from './config-paths'
import { ConfigMutationRejectedError, validateHostPolicyChange } from './mutation'
import type { DeploymentObservation } from './deployment-document'

type ReadonlyConfigValue<T> = T extends object
	? { readonly [K in keyof T]: ReadonlyConfigValue<T[K]> }
	: T
type ConfigValidationErrors = ReadonlyConfigValue<CoreConfigValidationErrors>

export type HostConfigSecret = Readonly<{
	path: readonly string[]
	source: 'env' | 'file' | 'sealed' | 'code' | 'saved'
	name?: string
	readonly: boolean
}>

export type HostConfigInputSnapshot = Readonly<{
	readonly: boolean
	mode: HostInputMode
	managedInput: Readonly<Record<string, unknown>> | null
	effectiveInput: Readonly<Record<string, unknown>>
	sources: readonly HostConfigSource[]
	shadowedPaths: readonly (readonly string[])[]
	secrets: readonly HostConfigSecret[]
	managedRevision: string
}>
type ConfigValueResult<O extends object = Readonly<Record<string, unknown>>> =
	HostConfigInputSnapshot & Readonly<{ config: ConfigSnapshot<O> }>
type HostPluginConfigResultOkBase<
	TReport = PluginApplyReport,
	O extends object = Readonly<Record<string, unknown>>,
> = ConfigValueResult<O> &
	Readonly<{
		ok: true
		persistence: Exclude<HostPersistenceResult, Readonly<{ status: 'unknown' }>>
		adoptionSource?: ConfigAdoptionSource
		desiredRevision: number
		appliedRevision: number | null
		report?: TReport
	}>
export type HostPluginConfigResultOk<
	TReport = PluginApplyReport,
	O extends object = Readonly<Record<string, unknown>>,
> =
	| (HostPluginConfigResultOkBase<TReport, O> &
			Readonly<{
				application: 'applied' | 'deferred'
				applyFailure?: undefined
			}>)
	| (HostPluginConfigResultOkBase<TReport, O> &
			Readonly<{
				application: 'saved-not-applied'
				applyFailure: ConfigApplyFailure
			}>)
export type HostPluginConfigResultErr =
	| (HostConfigInputSnapshot &
			Readonly<{
				ok: false
				code: 'validation_failed'
				state: 'unchanged'
				message: string
				errors: ConfigValidationErrors
			}>)
	| Readonly<{
			ok: false
			code:
				| 'invalid_input'
				| 'node_unavailable'
				| 'config_not_found'
				| 'mutation_rejected'
				| 'unlock_required'
			state: 'unchanged'
			message: string
	  }>
	| Readonly<{
			ok: false
			code: 'revision_conflict'
			state: 'unchanged'
			message: string
			managedRevision: string
	  }>
	| (HostConfigInputSnapshot &
			Readonly<{
				ok: false
				code: 'persistence_failed'
				state: 'unknown'
				message: string
				persistence: Readonly<{ status: 'unknown' }>
			}>)
export type HostPluginConfigResult<
	TReport = PluginApplyReport,
	O extends object = Readonly<Record<string, unknown>>,
> = HostPluginConfigResultOk<TReport, O> | HostPluginConfigResultErr

type HostPluginTargetOutput<TTarget extends PluginNodeTarget> =
	PluginTargetConfigOutput<TTarget> extends object
		? PluginTargetConfigOutput<TTarget>
		: Readonly<Record<string, unknown>>

/** Whole-document deployment inspection and adoption (`pluxel.yaml`). */
export interface HostDeployment {
	/** An owner selects that node's editing revision, including before a fork is deployed. */
	status(owner?: PluginNodeTarget): HostDeploymentState
	previewPending(
		options?: Pick<HostOperationOptions, 'signal'>,
	): Promise<HostPendingDeployment | null>
	reload(options?: HostDeploymentReloadOptions): Promise<HostDeploymentReloadResult>
}

/** Raw input edits, validation and reads share the catalog/lifecycle queue. */
export interface HostPluginConfig {
	get<TTarget extends PluginNodeTarget = PluginNodeTarget>(
		owner: TTarget,
		options?: Pick<HostOperationOptions, 'signal'>,
	): Promise<HostPluginConfigResult<PluginApplyReport, HostPluginTargetOutput<TTarget>>>
	validate<TTarget extends PluginNodeTarget = PluginNodeTarget>(
		owner: TTarget,
		change: NoInfer<PluginConfigChange<PluginTargetConfigInput<TTarget>>>,
		options?: HostOperationOptions,
	): Promise<HostPluginConfigResult<PluginApplyReport, HostPluginTargetOutput<TTarget>>>
	patch<TTarget extends PluginNodeTarget = PluginNodeTarget>(
		owner: TTarget,
		change: NoInfer<PluginConfigChange<PluginTargetConfigInput<TTarget>>>,
		options?: HostOperationOptions,
	): Promise<HostPluginConfigResult<PluginApplyReport, HostPluginTargetOutput<TTarget>>>
	apply<TTarget extends PluginNodeTarget = PluginNodeTarget>(
		owner: TTarget,
		expectedDesiredRevision: number,
		options?: Pick<HostOperationOptions, 'signal'>,
	): Promise<HostPluginConfigResult<PluginApplyReport, HostPluginTargetOutput<TTarget>>>
	reset<TTarget extends PluginNodeTarget = PluginNodeTarget>(
		owner: TTarget,
		paths?: readonly (readonly string[])[],
		options?: HostOperationOptions,
	): Promise<HostPluginConfigResult<PluginApplyReport, HostPluginTargetOutput<TTarget>>>
}

export type HostDeploymentState = Readonly<{
	readonly: boolean
	managedRevision: string
	document: DeploymentObservation
}>

export type HostDeploymentReloadOptions = Readonly<{
	signal?: AbortSignal
	/** If set, adopt only the document observed by previewPending(). */
	expectedRevision?: string
}>
export type HostPendingDeployment = Readonly<{
	revision: string
	policy: readonly HostPolicyField[]
	policyChanges: readonly Readonly<{
		path: readonly string[]
		before?: boolean | number | string | null
		after?: boolean | number | string | null
	}>[]
	configs: readonly Readonly<{
		owner: PluginNodeAddress
		change: 'added' | 'changed' | 'removed'
		paths: readonly (readonly string[])[]
	}>[]
}>
export type HostDeploymentReloadApplication =
	| Readonly<{
			owner: PluginNodeAddress
			application: 'applied' | 'deferred'
			applyFailure?: undefined
	  }>
	| Readonly<{
			owner: PluginNodeAddress
			application: 'saved-not-applied'
			applyFailure: ConfigApplyFailure
	  }>

export type HostDeploymentReloadResult = HostDeploymentState &
	Readonly<{
		changedNodes: readonly PluginNodeAddress[]
		policyChanged: boolean
		applications: readonly HostDeploymentReloadApplication[]
		report: PluginApplyReport
	}>
export async function previewPending(
	ctx: Context,
	options?: Pick<HostOperationOptions, 'signal'>,
): Promise<HostPendingDeployment | null> {
	return requirePluginHostCoordinator(ctx).runExclusive(
		'deployment-preview',
		async () => {
			const store = requireConfigService(ctx) as HostConfigStore
			const pending = await store.previewPendingDeployment()
			options?.signal?.throwIfAborted()
			if (!pending) return null
			await prepareConfigValue(pending.document.records)
			const records = new Map(
				pending.document.records.map((entry) => [pluginNodeIndexKey(entry.owner), entry]),
			)
			const previous = new Map(
				store.getManagedRecords().map((entry) => [pluginNodeIndexKey(entry.owner), entry]),
			)
			const configs: HostPendingDeployment['configs'][number][] = []
			for (const key of new Set([...previous.keys(), ...records.keys()])) {
				const a = previous.get(key)
				const b = records.get(key)
				if (configValueEqual(a?.config, b?.config)) continue
				configs.push({
					owner: (a ?? b)!.owner,
					change: !a ? 'added' : !b ? 'removed' : 'changed',
					paths: changedConfigPaths(a?.config ?? {}, b?.config ?? {}),
				})
			}
			const before = requireHostPolicyStore(ctx).managedSnapshot()
			const after = pending.document.policy
			return {
				revision: pending.revision,
				policy: changedPolicyFields(before, after),
				policyChanges: changedPolicyChoices(before, after),
				configs,
			}
		},
		options,
	)
}

type PolicyValue = boolean | number | string | null

function savedPolicyChoices(input: HostPolicyInput) {
	const choices = new Map<string, { path: string[]; value: PolicyValue }>()
	const add = (path: string[], value: PolicyValue) => {
		choices.set(JSON.stringify(path), { path, value })
	}
	for (const field of HOST_EXECUTION_POLICY_FIELDS) {
		const value = input[field]
		if (value !== undefined) add(['policy', field], value)
	}
	for (const { node, autoStart } of input.autoStart ?? [])
		add(['pluginNodes', formatPluginNodeReference(node), 'autoStart'], autoStart)
	for (const { node, deploy } of input.forks ?? [])
		add(['pluginNodes', formatPluginNodeReference(node), 'deploy'], deploy)
	for (const { consumer, token, provider } of input.dependencyOverrides ?? [])
		add(
			[
				'pluginNodes',
				formatPluginNodeReference(consumer),
				'dependencyOverrides',
				formatPluginDefinitionReference(token),
			],
			provider === null ? null : formatPluginNodeReference(provider),
		)
	// An explicit empty mapping overrides inherited defaults as a whole.
	if (input.providerDefaults?.length === 0) add(['policy', 'providerDefaults'], '{}')
	for (const { token, provider } of input.providerDefaults ?? [])
		add(
			['policy', 'providerDefaults', formatPluginDefinitionReference(token)],
			formatPluginNodeReference(provider),
		)
	return choices
}

function changedPolicyChoices(
	before: HostPolicyInput,
	after: HostPolicyInput,
): HostPendingDeployment['policyChanges'] {
	const previous = savedPolicyChoices(before)
	const next = savedPolicyChoices(after)
	const changes: HostPendingDeployment['policyChanges'][number][] = []
	for (const key of new Set([...previous.keys(), ...next.keys()])) {
		const a = previous.get(key)
		const b = next.get(key)
		if (Object.is(a?.value, b?.value)) continue
		changes.push({
			path: (a ?? b)!.path,
			...(a ? { before: a.value } : {}),
			...(b ? { after: b.value } : {}),
		})
	}
	return changes
}

function changedConfigPaths(
	before: Readonly<Record<string, unknown>>,
	after: Readonly<Record<string, unknown>>,
	parent: readonly string[] = [],
): readonly (readonly string[])[] {
	const paths: Array<readonly string[]> = []
	for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
		const a = before[key]
		const b = after[key]
		if (Object.hasOwn(before, key) === Object.hasOwn(after, key) && configValueEqual(a, b)) continue
		const path = [...parent, key]
		if (isConfigObject(a) && isConfigObject(b)) paths.push(...changedConfigPaths(a, b, path))
		else paths.push(path)
	}
	return paths
}

export function readHostConfigState(ctx: Context, owner?: PluginNodeTarget): HostDeploymentState {
	const service = requireConfigService(ctx) as HostConfigStore
	return Object.freeze({
		readonly: service.isReadonly,
		managedRevision:
			owner === undefined
				? service.managedRevision
				: service.managedRevisionFor(resolveNodeTarget(owner).address),
		document: service.observation,
	})
}

type ConfigLookup =
	| Readonly<{
			ok: true
			config: NonNullable<
				ReturnType<typeof pluginCatalogEntry>
			>['candidate']['declaration']['config'] & {}
	  }>
	| Readonly<{
			ok: false
			code: 'node_unavailable' | 'config_not_found'
			state: 'unchanged'
			message: string
	  }>

function configLookup(
	catalog: PluginCatalogSnapshot,
	state: HostGraphPolicySnapshot,
	owner: PluginNodeAddress,
	expectedControl?: PluginControlDescriptorData | PluginConstructor,
): ConfigLookup {
	const entry = availablePluginCatalogEntry(catalog, state, owner)
	if (!entry) {
		return {
			ok: false,
			code: 'node_unavailable',
			state: 'unchanged',
			message: 'Plugin node is unavailable in the committed runtime graph policy.',
		}
	}
	if (typeof expectedControl === 'function') {
		if (entry.candidate.implementation !== expectedControl)
			throw new PluginControlError(
				'stale_target',
				'Plugin constructor was replaced; obtain the current implementation address',
			)
	} else if (expectedControl !== undefined)
		assertPluginControlContract(entry, 'config', expectedControl)
	const config = entry.candidate.declaration.config
	if (!config) {
		return {
			ok: false,
			code: 'config_not_found',
			state: 'unchanged',
			message: 'No config schema is registered for this Plugin node.',
		}
	}
	return { ok: true, config }
}

export function lookupPluginConfig(
	ctx: Context,
	owner: PluginNodeAddress,
	options?: HostOperationOptions,
): Promise<ConfigLookup> {
	return requirePluginHostCoordinator(ctx).readCommitted(
		(view) => configLookup(view.catalog, view.graphPolicy.snapshot, owner),
		options,
	)
}

export type { ConfigRevisionNotice } from './config-store'
export function observePluginConfig(
	ctx: Context,
	owner: PluginNodeAddress,
	listener: (notice: ConfigRevisionNotice) => void,
): () => void {
	return (requireConfigService(ctx) as HostConfigStore).observeConfig(owner, listener)
}
export type ConfigAdoptionSource = 'file' | 'management' | 'plugin' | 'retry'
const recentAttempts = new WeakMap<
	Context,
	Map<string, { revision: number; source: ConfigAdoptionSource; failure?: ConfigApplyFailure }>
>()
type ConfigApplicationState =
	| Readonly<{
			adoptionSource?: ConfigAdoptionSource
			desiredRevision: number
			appliedRevision: number | null
			application: 'applied' | 'deferred'
	  }>
	| Readonly<{
			adoptionSource?: ConfigAdoptionSource
			desiredRevision: number
			appliedRevision: number | null
			application: 'saved-not-applied'
			applyFailure: ConfigApplyFailure
	  }>
function configApplicationState(ctx: Context, owner: PluginNodeAddress): ConfigApplicationState {
	const configService = requireConfigService(ctx) as HostConfigStore
	const desiredRevision = configService.getConfigRevision(owner)
	const appliedRevision = configService.getAppliedConfigRevision(owner)
	const last = recentAttempts.get(ctx.root)?.get(pluginNodeIndexKey(owner))
	const base = {
		...(last?.revision === desiredRevision ? { adoptionSource: last.source } : {}),
		desiredRevision,
		appliedRevision,
	}
	if (!requirePluginService(ctx).isRunning(owner)) {
		return { ...base, application: 'deferred' }
	}
	if (appliedRevision === desiredRevision) {
		return { ...base, application: 'applied' }
	}
	return {
		...base,
		application: 'saved-not-applied',
		applyFailure:
			last?.revision === desiredRevision && last.failure
				? last.failure
				: Object.freeze({
						code: 'restart_required' as const,
						message: 'Restart the Plugin to adopt this configuration.',
					}),
	}
}

function inputSnapshot(
	store: HostConfigStore,
	owner: PluginNodeAddress,
	managed = store.getManagedInput(owner),
	candidate?: ConfigInputCandidate,
): HostConfigInputSnapshot {
	const credentials = store.secretViews(owner, candidate)
	return Object.freeze({
		readonly: store.isReadonly,
		mode: store.getMode(owner),
		managedInput: managed,
		effectiveInput: snapshotConfigInput(store.composeConfig(owner, managed)),
		sources: store.getConfigSources(owner, managed),
		shadowedPaths: Object.freeze([
			...store.getShadowedPaths(owner, managed),
			...credentials.shadowedPaths,
		]),
		secrets: credentials.secrets,
		managedRevision: store.managedRevisionFor(owner),
	})
}

function snapshot(
	store: HostConfigStore,
	owner: PluginNodeAddress,
	output: Readonly<Record<string, unknown>>,
	managed = store.getManagedInput(owner),
	candidate?: ConfigInputCandidate,
	ownerLocal = false,
): ConfigValueResult {
	return Object.freeze({
		...inputSnapshot(store, owner, managed, candidate),
		config: immutableConfigRecord(ownerLocal ? output : store.redactOutput(owner, output, managed)),
	})
}

function needsUnlock(error: unknown): error is VaultError {
	return error instanceof VaultError && error.code === 'missing_identity'
}

function failure(error: unknown): HostPluginConfigResultErr {
	return {
		ok: false,
		code: needsUnlock(error)
			? 'unlock_required'
			: error instanceof ConfigMutationRejectedError
				? 'mutation_rejected'
				: 'invalid_input',
		state: 'unchanged',
		message: errorText(error),
	}
}
export async function pluginConfigGet(
	ctx: Context,
	owner: PluginNodeAddress,
	options?: Pick<HostOperationOptions, 'signal'>,
	expectedControl?: PluginControlDescriptorData | PluginConstructor,
	ownerLocal = false,
	catalogFallback?: () => PluginCatalogSnapshot,
): Promise<HostPluginConfigResult> {
	const coordinator = requirePluginHostCoordinator(ctx)
	return coordinator.runExclusive(
		'plugin-config-read',
		async (session) => {
			const store = requireConfigService(ctx) as HostConfigStore
			const state = session.state()
			const catalog =
				state.catalog.revision === 0 && catalogFallback ? catalogFallback() : state.catalog
			const lookup = configLookup(catalog, state.graphPolicy.snapshot, owner, expectedControl)
			if (lookup.ok === false) return lookup
			let output: Readonly<Record<string, unknown>>
			try {
				const candidate = await store.resolveConfigInput(
					owner,
					lookup.config,
					undefined,
					!ownerLocal,
				)
				if (candidate.layers.unavailable) {
					if (ownerLocal)
						return failure(
							new VaultError(
								'missing_identity',
								'Unlock the Vault to read saved configuration credentials.',
							),
						)
					const validation = await store.validateEffective(
						owner,
						lookup.config,
						candidate.effective,
					)
					if (validation.ok === false)
						throw new ConfigValidationError('Validation failed.', validation.errors)
					output = validation.output
				} else {
					output = await store.ensureValidated(owner, lookup.config, {
						effective: candidate.effective,
					})
				}
			} catch (error) {
				if (needsUnlock(error)) return failure(error)
				if (error instanceof ConfigValidationError)
					return {
						ok: false,
						code: 'validation_failed',
						state: 'unchanged',
						message: 'Validation failed.',
						errors: error.errors,
						...inputSnapshot(store, owner),
					}
				throw error
			}
			return {
				ok: true,
				persistence: { status: 'unchanged' },
				...snapshot(store, owner, output, undefined, undefined, ownerLocal),
				...configApplicationState(ctx, owner),
			}
		},
		options,
	)
}
export async function pluginConfigValidate(
	ctx: Context,
	owner: PluginNodeAddress,
	change: PluginConfigChange,
	options?: HostOperationOptions,
	expectedControl?: PluginControlDescriptorData | PluginConstructor,
	catalogFallback?: () => PluginCatalogSnapshot,
): Promise<HostPluginConfigResult> {
	const coordinator = requirePluginHostCoordinator(ctx)
	return coordinator.runExclusive(
		'plugin-config-read',
		async (session) => {
			const store = requireConfigService(ctx) as HostConfigStore
			const conflict = configRevisionConflict(
				store.managedRevisionFor(owner),
				options?.expectedManagedRevision,
			)
			if (conflict) return conflict
			const state = session.state()
			const catalog =
				state.catalog.revision === 0 && catalogFallback ? catalogFallback() : state.catalog
			const lookup = configLookup(catalog, state.graphPolicy.snapshot, owner, expectedControl)
			if (lookup.ok === false) return lookup
			let candidate: ConfigInputCandidate
			try {
				candidate = await store.prepareConfigEdit(
					owner,
					lookup.config,
					{
						managed: changeConfigInput(store.getManagedInput(owner), change),
						remove: change.remove,
					},
					false,
				)
			} catch (error) {
				if (error instanceof ConfigValidationError)
					return {
						ok: false,
						code: 'validation_failed',
						state: 'unchanged',
						message: error.message,
						errors: error.errors,
						...inputSnapshot(store, owner),
					}
				if (error instanceof TypeError || needsUnlock(error)) return failure(error)
				throw error
			}
			const { managed, effective } = candidate
			const validation = await store.validateEffective(owner, lookup.config, effective)
			if (validation.ok === false)
				return {
					ok: false,
					code: 'validation_failed',
					state: 'unchanged',
					message: 'Validation failed.',
					errors: validation.errors,
					...inputSnapshot(store, owner, managed, candidate),
				}
			return {
				ok: true,
				persistence: { status: 'unchanged' },
				...snapshot(store, owner, validation.output, managed, candidate),
				...configApplicationState(ctx, owner),
			}
		},
		options,
	)
}

async function applyDesiredConfig(
	ctx: Context,
	owner: PluginNodeAddress,
	session: HostPluginGraphExclusiveSession<CommitSummary>,
	desired: Readonly<Record<string, unknown>>,
	desiredRevision: number,
	source: ConfigAdoptionSource,
): Promise<
	| {
			application: 'applied' | 'deferred'
			report: PluginApplyReport
	  }
	| {
			application: 'saved-not-applied'
			report: PluginApplyReport
			applyFailure: ConfigApplyFailure
	  }
> {
	const key = pluginNodeIndexKey(owner)
	const attempts = recentAttempts.get(ctx.root) ?? new Map()
	attempts.set(key, { revision: desiredRevision, source })
	recentAttempts.set(ctx.root, attempts)
	if (!requirePluginService(ctx).isRunning(owner)) {
		return { application: 'deferred', report: session.report() }
	}
	const notification = await notifyRunningPluginConfigUpdate(
		requirePluginService(ctx),
		owner,
		desired,
		desiredRevision,
	)
	const projected = session.report()
	if (notification.status === 'applied') {
		return { application: 'applied', report: projected }
	}
	const messages = {
		listener_not_registered: 'A changed config declaration has no update listener.',
		listener_failed: 'A Plugin config update listener failed.',
		restart_required: 'Restart the Plugin to adopt this configuration.',
		generation_changed: 'The Plugin generation changed before the config update was confirmed.',
	} as const
	const applyFailure = Object.freeze({
		code: notification.status,
		message: messages[notification.status],
		...('path' in notification ? { path: notification.path } : {}),
	})
	attempts.set(key, { revision: desiredRevision, source, failure: applyFailure })
	return { application: 'saved-not-applied', report: projected, applyFailure }
}

async function mutatePluginConfig(
	ctx: Context,
	owner: PluginNodeAddress,
	reason: string,
	build: (current: Readonly<Record<string, unknown>> | null) => ConfigInputEdit,
	options?: HostOperationOptions,
	expectedControl?: PluginControlDescriptorData | PluginConstructor,
	source: ConfigAdoptionSource = 'management',
): Promise<HostPluginConfigResult> {
	const coordinator = requirePluginHostCoordinator(ctx)
	return coordinator.runExclusive(
		reason,
		async (session) => {
			const store = requireConfigService(ctx) as HostConfigStore
			const conflict = configRevisionConflict(
				store.managedRevisionFor(owner),
				options?.expectedManagedRevision,
			)
			if (conflict) return conflict
			const { catalog, graphPolicy } = session.state()
			const lookup = configLookup(catalog, graphPolicy.snapshot, owner, expectedControl)
			if (lookup.ok === false) return lookup
			let candidate: ConfigInputCandidate
			try {
				store.assertManagedMutation()
				candidate = await store.prepareConfigEdit(
					owner,
					lookup.config,
					build(store.getManagedInput(owner)),
				)
				await prepareConfigValue(candidate.managed)
			} catch (error) {
				if (error instanceof ConfigValidationError)
					return {
						ok: false,
						code: 'validation_failed',
						state: 'unchanged',
						message: error.message,
						errors: error.errors,
						...inputSnapshot(store, owner),
					}
				if (
					error instanceof TypeError ||
					error instanceof ConfigMutationRejectedError ||
					needsUnlock(error)
				)
					return failure(error)
				throw error
			}
			const { managed, effective } = candidate
			const validation = await store.validateEffective(owner, lookup.config, effective)
			if (validation.ok === false)
				return {
					ok: false,
					code: 'validation_failed',
					state: 'unchanged',
					message: 'Validation failed.',
					errors: validation.errors,
					...inputSnapshot(store, owner, managed, candidate),
				}
			options?.signal?.throwIfAborted()
			const staged = store.stageManagedConfig({
				owner,
				authority: lookup.config,
				expectedRevision: store.getConfigRevision(owner),
				value: validation.output,
				managed,
				candidate,
			})
			try {
				await store.flush()
			} catch (error) {
				store.discardManagedConfig(staged)
				if (error instanceof DeploymentRevisionConflict) {
					try {
						await reloadSavedConfigExclusive(ctx, session, catalog, 'observe')
					} catch (observationError) {
						ctx.logger.error('Deployment changed before the config edit could be saved', {
							error: observationError,
						})
					}
					return {
						ok: false,
						code: 'revision_conflict',
						state: 'unchanged',
						message: error.message,
						managedRevision: store.managedRevisionFor(owner),
					}
				}
				if (error instanceof DeploymentEditError || needsUnlock(error)) return failure(error)
				return {
					ok: false,
					code: 'persistence_failed',
					state: 'unknown',
					message: errorText(error),
					persistence: { status: 'unknown' },
					...inputSnapshot(store, owner),
				}
			}
			const output = store.confirmManagedConfig(staged)
			const applied = staged.desiredChanged
				? await applyDesiredConfig(
						ctx,
						owner,
						session,
						output,
						store.getConfigRevision(owner),
						source,
					)
				: undefined
			if (staged.changed || staged.desiredChanged) store.notifyConfig(owner)
			const state = configApplicationState(ctx, owner)
			const common = {
				ok: true as const,
				persistence: staged.changed
					? ({ status: 'confirmed', retention: store.retention } as const)
					: ({ status: 'unchanged' } as const),
				...snapshot(store, owner, output, undefined, undefined, source === 'plugin'),
				...(state.adoptionSource === undefined ? {} : { adoptionSource: state.adoptionSource }),
				desiredRevision: state.desiredRevision,
				appliedRevision: state.appliedRevision,
			}
			if (applied) {
				return applied.application === 'saved-not-applied'
					? {
							...common,
							application: 'saved-not-applied',
							applyFailure: applied.applyFailure,
							report: applied.report,
						}
					: { ...common, application: applied.application, report: applied.report }
			}
			return state.application === 'saved-not-applied'
				? { ...common, application: 'saved-not-applied', applyFailure: state.applyFailure }
				: { ...common, application: state.application }
		},
		options,
	)
}

/** External documents are validated completely before publishing any raw input or output. */
export function reloadSavedConfig(
	ctx: Context,
	catalogSnapshot: () => PluginCatalogSnapshot,
	mode: 'adopt',
	options?: HostDeploymentReloadOptions,
): Promise<HostDeploymentReloadResult>
export function reloadSavedConfig(
	ctx: Context,
	catalogSnapshot: () => PluginCatalogSnapshot,
	mode?: 'observe' | 'initial',
): Promise<void>
export function reloadSavedConfig(
	ctx: Context,
	catalogSnapshot: () => PluginCatalogSnapshot,
	mode: 'observe' | 'adopt' | 'initial' = 'observe',
	options?: HostDeploymentReloadOptions,
): Promise<HostDeploymentReloadResult | void> {
	const coordinator = requirePluginHostCoordinator(ctx)
	return coordinator.runExclusive(
		'config-file-reload',
		(session) => reloadSavedConfigExclusive(ctx, session, catalogSnapshot(), mode, options),
		options,
	)
}

async function reloadSavedConfigExclusive(
	ctx: Context,
	session: HostPluginGraphExclusiveSession<CommitSummary>,
	catalog: PluginCatalogSnapshot,
	mode: 'observe' | 'adopt' | 'initial',
	options?: HostDeploymentReloadOptions,
): Promise<HostDeploymentReloadResult | void> {
	const store = requireConfigService(ctx) as HostConfigStore
	const summary = (
		changes?: Pick<
			HostDeploymentReloadResult,
			'changedNodes' | 'policyChanged' | 'applications' | 'report'
		>,
	): HostDeploymentReloadResult | void => {
		// Startup and file observers have no control-plane reader for a revision token.
		if (mode !== 'adopt') return
		return {
			...readHostConfigState(ctx),
			...(changes ?? {
				changedNodes: [],
				policyChanged: false,
				applications: [],
				report: session.report(),
			}),
		}
	}
	try {
		const document = await store.readExternal(
			mode === 'adopt',
			mode === 'initial',
			options?.expectedRevision,
		)
		if (!document) return summary()
		await prepareConfigValue(document.records)
		const policy = requireHostPolicyStore(ctx)
		const changedPolicy = !hostPolicyInputEqual(policy.managedSnapshot(), document.policy)
		if (mode !== 'initial' && !changedPolicy && store.matchesManaged(document.records)) {
			await store.assertExternalCurrent(document)
			store.acceptExternal(document, [])
			return summary()
		}
		const state =
			changedPolicy || mode === 'initial'
				? policy.effectiveSnapshot(document.policy)
				: session.state().graphPolicy.snapshot
		const recordIndex = new Map(
			document.records.map((record) => [pluginNodeIndexKey(record.owner), record.config]),
		)
		const owners = new Map(
			[...store.getManagedRecords(), ...document.records].map((entry) => [
				pluginNodeIndexKey(entry.owner),
				entry.owner,
			]),
		)
		const configured = new Set(owners.keys())
		for (const { address, candidate } of catalog.entries) {
			const config = candidate.declaration.config
			if (!config || !hasConfigSecrets(config.schema)) continue
			const owner = parsePluginNodeAddress({ definition: address, variant: 'default' })
			owners.set(pluginNodeIndexKey(owner), owner)
			for (const forkId of listForkIds(state, address)) {
				const fork = parsePluginNodeAddress({ definition: address, variant: 'fork', forkId })
				owners.set(pluginNodeIndexKey(fork), fork)
			}
		}
		const validated: Parameters<HostConfigStore['acceptExternal']>[1][number][] = []
		const collect: Array<() => Promise<void>> = []
		for (const owner of owners.values()) {
			const lookup = configLookup(catalog, state, owner)
			const managed = recordIndex.get(pluginNodeIndexKey(owner)) ?? null
			if (lookup.ok === false) {
				const schema = pluginCatalogEntry(catalog, owner.definition)?.candidate.declaration.config
					?.schema
				if (schema && managed) {
					assertNoPlaintextSecrets(schema, managed, managed)
					assertNoPlaintextSecrets(schema, managed, store.composeConfig(owner, managed))
				}
				if (lookup.code === 'config_not_found' && managed !== null) {
					const ref = formatPluginNodeReference(owner)
					throw new Error(`${ref}: ${lookup.message}`)
				}
				continue
			}
			const hasDocumentInput = configured.has(pluginNodeIndexKey(owner))
			const candidate = await store.resolveConfigInput(
				owner,
				lookup.config,
				managed,
				mode === 'initial' || !hasDocumentInput,
			)
			if (candidate.layers.unavailable) continue
			const { effective } = candidate
			collect.push(() => store.collectConfigOrphans(owner, lookup.config, managed))
			if (!hasDocumentInput) continue
			if (store.matchesValidatedInput(owner, lookup.config, effective)) continue
			const result = await store.validateEffective(owner, lookup.config, effective)
			if (result.ok === false) {
				if (mode === 'initial' && store.isolateInvalidStartup) {
					store.recordStartupConfigRejection(owner)
					continue
				}
				const ref = formatPluginNodeReference(owner)
				const issue = Object.values(result.errors).flatMap((group) =>
					Object.values(group).flat(),
				)[0]
				const at = document.locate(['pluginNodes', ref, 'config', ...(issue?.path ?? [])])
				const location = at ? `pluxel.yaml:${at.line}:${at.column}` : 'pluxel.yaml'
				throw new Error(
					`[host:config] External document rejected by a Plugin config schema at ${location} (${ref} ${issue?.path.join('.') ?? ''}): ${issue?.message ?? 'invalid configuration'}`,
					{ cause: result.errors },
				)
			}
			validated.push({
				owner,
				authority: lookup.config,
				expectedRevision: store.getConfigRevision(owner),
				value: result.output,
				effective,
			})
		}
		const changedOwners = [...owners.values()].filter(
			(owner) =>
				!configValueEqual(
					store.getManagedInput(owner),
					recordIndex.get(pluginNodeIndexKey(owner)) ?? null,
				),
		)
		options?.signal?.throwIfAborted()
		let updates: ReturnType<HostConfigStore['acceptExternal']> = []
		let report: PluginApplyReport
		if (changedPolicy && session.state().catalog.revision === 0) {
			const currentPolicy = session.state().graphPolicy
			validateHostPolicyChange(catalog, currentPolicy.snapshot, state)
			if (!policy.stageExternalPolicy)
				throw new Error('[host] Host policy store does not support external policy adoption')
			const publishExternalPolicy = policy.stageExternalPolicy(
				currentPolicy.revision,
				document.policy,
			)
			if (mode !== 'initial') await store.assertExternalCurrent(document)
			publishExternalPolicy()
			updates = store.acceptExternal(document, validated)
			report = session.report()
		} else if (changedPolicy) {
			report = await session.update({
				policyInput: document.policy,
				reason: 'deployment-file-adopt',
				assertExternalDocumentCurrent: () => store.assertExternalCurrent(document),
				onGraphCommitted() {
					updates = store.acceptExternal(document, validated)
				},
			})
		} else {
			if (mode !== 'initial') await store.assertExternalCurrent(document)
			updates = store.acceptExternal(document, validated)
			report = session.report()
		}
		for (const cleanup of collect) await cleanup()

		const applications: HostDeploymentReloadResult['applications'][number][] = []
		for (const update of updates) {
			const applied = await applyDesiredConfig(
				ctx,
				update.owner,
				session,
				update.snapshot,
				update.revision,
				'file',
			)
			applications.push(
				applied.application === 'saved-not-applied'
					? {
							owner: update.owner,
							application: 'saved-not-applied',
							applyFailure: applied.applyFailure,
						}
					: {
							owner: update.owner,
							application: applied.application,
						},
			)
		}
		const changedNodes = [
			...new Map(
				[...changedOwners, ...updates.map((u) => u.owner)].map((address) => [
					pluginNodeIndexKey(address),
					address,
				]),
			).values(),
		]
		for (const owner of changedNodes) store.notifyConfig(owner)
		return summary({ changedNodes, policyChanged: changedPolicy, applications, report })
	} catch (error) {
		if (!(error instanceof DeploymentRevisionConflict) && !options?.signal?.aborted)
			store.rejectExternal(error)
		throw error
	}
}

export async function pluginConfigPatch(
	ctx: Context,
	owner: PluginNodeAddress,
	change: PluginConfigChange,
	options?: HostOperationOptions,
	expectedControl?: PluginControlDescriptorData | PluginConstructor,
): Promise<HostPluginConfigResult> {
	return mutatePluginConfig(
		ctx,
		owner,
		'plugin-config-patch',
		(current) => ({ managed: changeConfigInput(current, change), remove: change.remove }),
		options,
		expectedControl,
	)
}
export async function pluginConfigApply(
	ctx: Context,
	owner: PluginNodeAddress,
	expectedDesiredRevision: number,
	options?: Pick<HostOperationOptions, 'signal'>,
	expectedControl?: PluginControlDescriptorData | PluginConstructor,
): Promise<HostPluginConfigResult> {
	const coordinator = requirePluginHostCoordinator(ctx)
	return coordinator.runExclusive(
		'plugin-config-apply',
		async (session) => {
			const store = requireConfigService(ctx) as HostConfigStore
			const { catalog, graphPolicy } = session.state()
			const lookup = configLookup(catalog, graphPolicy.snapshot, owner, expectedControl)
			if (lookup.ok === false) return lookup
			let revision = store.getConfigRevision(owner)
			if (!Number.isSafeInteger(expectedDesiredRevision) || expectedDesiredRevision < 0)
				return failure(
					new TypeError('Expected desired revision must be a nonnegative safe integer'),
				)
			if (revision !== expectedDesiredRevision)
				return {
					ok: false,
					code: 'revision_conflict',
					state: 'unchanged',
					message: 'Desired configuration changed; refresh before applying.',
					managedRevision: store.managedRevisionFor(owner),
				}
			let output = store.tryGetValidatedConfig(owner, lookup.config)
			if (!output) {
				try {
					output = await store.ensureValidated(owner, lookup.config)
					revision = store.getConfigRevision(owner)
				} catch (error) {
					if (error instanceof ConfigValidationError)
						return {
							ok: false,
							code: 'validation_failed',
							state: 'unchanged',
							message: 'Validation failed.',
							errors: error.errors,
							...inputSnapshot(store, owner),
						}
					throw error
				}
			}
			const applied =
				store.getAppliedConfigRevision(owner) === revision
					? undefined
					: await applyDesiredConfig(ctx, owner, session, output, revision, 'retry')
			if (applied) store.notifyConfig(owner, applied.application === 'saved-not-applied')
			const state = configApplicationState(ctx, owner)
			const common = {
				ok: true as const,
				persistence: { status: 'unchanged' } as const,
				...snapshot(store, owner, output),
				...(state.adoptionSource === undefined ? {} : { adoptionSource: state.adoptionSource }),
				desiredRevision: state.desiredRevision,
				appliedRevision: state.appliedRevision,
			}
			if (applied) {
				return applied.application === 'saved-not-applied'
					? {
							...common,
							application: 'saved-not-applied',
							applyFailure: applied.applyFailure,
							report: applied.report,
						}
					: { ...common, application: applied.application, report: applied.report }
			}
			return state.application === 'saved-not-applied'
				? { ...common, application: 'saved-not-applied', applyFailure: state.applyFailure }
				: { ...common, application: state.application }
		},
		options,
	)
}

export async function accessOwnPluginConfig(
	ctx: Context,
	scope: PluginConfigAccess,
	operation: PluginConfigOperation,
	expectedManagedRevision?: string,
): Promise<PluginOwnConfigResult<Record<string, unknown>>> {
	const owner = scope.owner.pluginInfo?.nodeAddress
	const withdrawn = {
		ok: false,
		code: 'generation_changed',
		message: 'Plugin generation has been withdrawn.',
	} as const
	if (!owner || scope.signal.aborted) return withdrawn
	const coordinator = requirePluginHostCoordinator(ctx)
	const options = { signal: scope.signal, expectedManagedRevision }
	let result: HostPluginConfigResult
	try {
		// A borrowed Plugin cannot wait behind the coordinator that may be draining it.
		if (!coordinator.canReadImmediately())
			return {
				ok: false,
				code: 'host_busy',
				message: 'The Host is coordinating another operation. Reread after completion.',
			}
		if (operation.kind === 'get')
			result = await pluginConfigGet(ctx, owner, options, undefined, true)
		else {
			let set: Readonly<Record<string, unknown>> | undefined
			let paths: readonly (readonly string[])[] | undefined
			try {
				if (operation.kind === 'patch') {
					const change = operation.change
					assertDataObject(change, 'plugin config mutation', ['set', 'remove'])
					if (change.set !== undefined) set = snapshotConfigInput(change.set)
					if (change.remove !== undefined) {
						assertConfigPaths(change.remove)
						paths = change.remove
					}
				} else if (operation.paths !== undefined) {
					assertConfigPaths(operation.paths)
					paths = operation.paths
				}
			} catch (error) {
				if (error instanceof TypeError)
					return { ok: false, code: 'invalid_input', message: error.message }
				throw error
			}
			if (
				Object.keys(set ?? {}).some((key) => Object.hasOwn(scope.childKeys, key)) ||
				paths?.some((path) => Object.hasOwn(scope.childKeys, path[0]!))
			)
				return {
					ok: false,
					code: 'mutation_rejected',
					message: 'Cannot edit a child Part declaration.',
				}
			const owningPath = scope.path
			const compositeSet =
				set &&
				owningPath.reduceRight<Record<string, unknown>>((value, key) => ({ [key]: value }), set)
			result = await mutatePluginConfig(
				ctx,
				owner,
				operation.kind === 'reset' ? 'plugin-config-reset' : 'plugin-config-patch',
				(current) => {
					const all = operation.kind === 'reset' && paths === undefined
					const reset = all ? { path: owningPath, exclude: scope.childKeys } : undefined
					if (all && owningPath.length === 0 && Object.keys(scope.childKeys).length === 0)
						return { managed: null, reset }
					const relative = all
						? Object.keys(ownConfigSlice(scope, current) ?? {}).map((key) => [key])
						: paths
					const remove = relative?.map((path) => owningPath.concat(path))
					return {
						managed: changeConfigInput(current, { set: compositeSet, remove }),
						remove,
						reset,
					}
				},
				options,
				undefined,
				'plugin',
			)
		}
	} catch (error) {
		if (scope.signal.aborted || coordinator.isDisposed) return withdrawn
		throw error
	}
	if (result.ok === false) {
		if (result.code === 'validation_failed') {
			const errors = groupConfigIssues(
				Object.values(result.errors)
					.flatMap((fields) => Object.values(fields).flat())
					.filter(({ path }) => pathBelongsTo(scope, path))
					.map(({ message, path }) => ({ message, path: path.slice(scope.path.length) })),
			)
			return {
				ok: false,
				code: result.code,
				message: 'Composite configuration failed validation.',
				errors,
			}
		}
		if (result.code === 'revision_conflict')
			return {
				ok: false,
				code: result.code,
				message: result.message,
				managedRevision: result.managedRevision,
			}
		return { ok: false, code: result.code, message: result.message }
	}
	const applyFailure = result.application === 'saved-not-applied' ? result.applyFailure : undefined
	return {
		ok: true,
		config: ownConfigSlice(scope, result.config) ?? Object.freeze({}),
		managedInput: ownConfigSlice(scope, result.managedInput),
		managedRevision: result.managedRevision,
		mode: result.mode,
		readonly: result.readonly,
		shadowedPaths: result.shadowedPaths
			.filter((path) => pathBelongsTo(scope, path))
			.map((path) => path.slice(scope.path.length)),
		secrets: result.secrets.flatMap((secret) =>
			pathBelongsTo(scope, secret.path)
				? [{ ...secret, path: secret.path.slice(scope.path.length) }]
				: [],
		),
		desiredRevision: result.desiredRevision,
		appliedRevision: result.appliedRevision,
		application: result.application,
		...(applyFailure
			? {
					applyFailure: {
						code: applyFailure.code,
						message: applyFailure.message,
						...(applyFailure.path && pathBelongsTo(scope, applyFailure.path)
							? { path: applyFailure.path.slice(scope.path.length) }
							: {}),
					},
				}
			: {}),
		persistence: result.persistence,
	}
}
function pathBelongsTo(scope: PluginConfigAccess, path: readonly (string | number)[]): boolean {
	return (
		scope.path.every((part, index) => part === path[index]) &&
		!Object.hasOwn(scope.childKeys, String(path[scope.path.length]))
	)
}
function ownConfigSlice(
	scope: PluginConfigAccess,
	record: Readonly<Record<string, unknown>> | null,
): Readonly<Record<string, unknown>> | null {
	let value: unknown = record
	for (const key of scope.path) value = isConfigObject(value) ? value[key] : undefined
	if (!isConfigObject(value)) return null
	const own = Object.fromEntries(
		Object.entries(value).filter(([key]) => !Object.hasOwn(scope.childKeys, key)),
	)
	return immutableConfigRecord(own)
}

export async function pluginConfigReset(
	ctx: Context,
	owner: PluginNodeAddress,
	paths?: readonly (readonly string[])[],
	options?: HostOperationOptions,
	expectedControl?: PluginControlDescriptorData | PluginConstructor,
): Promise<HostPluginConfigResult> {
	return mutatePluginConfig(
		ctx,
		owner,
		'plugin-config-reset',
		(current) => {
			if (paths === undefined) return { managed: null, reset: { path: [] } }
			assertConfigPaths(paths)
			return {
				managed: paths.length === 0 ? current : changeConfigInput(current, { remove: paths }),
				remove: paths,
			}
		},
		options,
		expectedControl,
	)
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error)
}

export function refreshUnlockedConfig(ctx: Context, store: HostConfigStore): void {
	store.observeVaultUnlock((nodes) => {
		const coordinator = requirePluginHostCoordinator(ctx)
		void coordinator
			.runExclusive('config-vault-unlock', async (session) => {
				const { catalog, graphPolicy } = session.state()
				for (const { owner } of nodes) {
					const lookup = configLookup(catalog, graphPolicy.snapshot, owner)
					if (!lookup.ok) continue
					const previous = store.getConfigRevision(owner)
					try {
						const output = await store.ensureValidated(owner, lookup.config)
						const revision = store.getConfigRevision(owner)
						if (previous !== revision)
							await applyDesiredConfig(ctx, owner, session, output, revision, 'file')
					} catch (error) {
						if (!(error instanceof ConfigValidationError)) throw error
					}
					store.notifyConfig(owner, true)
				}
			})
			.catch(() => {
				if (!coordinator.isDisposed)
					ctx.logger.error('Could not refresh configuration after Vault unlock.')
			})
	})
}
