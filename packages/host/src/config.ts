import { DeploymentRevisionConflict } from './document-storage'
import {
	formatPluginNodeReference,
	pluginNodeAddressEqual,
	pluginNodeIndexKey,
	type CommitSummary,
	type Context,
	type PluginNodeAddress,
	type PluginConstructor,
	type ConfigSnapshot,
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
	type PluginConfigAccess,
} from '@pluxel/core/internal'
import {
	ConfigValidationError,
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
import type { HostStateSnapshot } from './policy'
import { requireHostStateStore, requirePluginHostCoordinator } from './install'
import type { HostConfigStore, HostConfigSource } from './config-store'
import { assertDataObject, mergeRecord, snapshotConfigInput } from './config-records'
import type { HostInputMode } from './input-mode'
import type { HostPersistenceResult } from './persistence'
import { assertConfigPaths, removeConfigPaths } from './config-paths'
import { ConfigMutationRejectedError } from './mutation'
import type { DeploymentObservation } from './deployment-document'

type ReadonlyConfigValue<T> = T extends object
	? { readonly [K in keyof T]: ReadonlyConfigValue<T[K]> }
	: T
type ConfigValidationErrors = ReadonlyConfigValue<CoreConfigValidationErrors>

export type HostConfigMutation<I = Readonly<Record<string, unknown>>> = PluginConfigChange<I>
export type HostConfigInputSnapshot = Readonly<{
	readonly: boolean
	mode: HostInputMode
	managedInput: Readonly<Record<string, unknown>> | null
	effectiveInput: Readonly<Record<string, unknown>>
	sources: readonly HostConfigSource[]
	shadowedPaths: readonly (readonly string[])[]
	managedRevision: string
}>
type ConfigValueResult<O extends object = Readonly<Record<string, unknown>>> =
	HostConfigInputSnapshot & Readonly<{ config: ConfigSnapshot<O> }>
export type HostPluginConfigResultOk<
	TReport = PluginApplyReport,
	O extends object = Readonly<Record<string, unknown>>,
> = ConfigValueResult<O> &
	Readonly<{
		ok: true
		persistence: HostPersistenceResult
		application: 'applied' | 'deferred' | 'saved-not-applied'
		adoptionSource?: ConfigAdoptionSource
		desiredRevision: number
		appliedRevision: number | null
		report?: TReport
		applyFailure?: Readonly<{
			code: 'listener_not_registered' | 'listener_failed' | 'generation_changed'
			message: string
			path?: readonly string[]
		}>
	}>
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
			code: 'invalid_input' | 'node_unavailable' | 'config_not_found' | 'mutation_rejected'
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

/** Raw input edits, validation and reads share the catalog/lifecycle queue. */
export interface HostPluginConfig {
	reload(): Promise<HostConfigState>
	status(): HostConfigState
	get(owner: PluginNodeAddress): Promise<HostPluginConfigResult>
	validate(
		owner: PluginNodeAddress,
		change: HostConfigMutation,
		options?: HostOperationOptions,
	): Promise<HostPluginConfigResult>
	patch(
		owner: PluginNodeAddress,
		change: HostConfigMutation,
		options?: HostOperationOptions,
	): Promise<HostPluginConfigResult>
	apply(
		owner: PluginNodeAddress,
		expectedDesiredRevision: number,
		options?: HostOperationOptions,
	): Promise<HostPluginConfigResult>
	reset(
		owner: PluginNodeAddress,
		paths?: readonly (readonly string[])[],
		options?: HostOperationOptions,
	): Promise<HostPluginConfigResult>
}

export type HostConfigState = Readonly<{ readonly: boolean; document: DeploymentObservation }>

export function readHostConfigState(ctx: Context): HostConfigState {
	const service = requireConfigService(ctx) as HostConfigStore
	return Object.freeze({ readonly: service.isReadonly, document: service.observation })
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
	state: HostStateSnapshot,
	owner: PluginNodeAddress,
	expectedControl?: string | null | PluginConstructor,
	persistedForks?: ReadonlySet<string>,
): ConfigLookup {
	const entry = pluginCatalogEntry(catalog, owner.definition)
	if (
		!entry ||
		(owner.variant === 'fork' &&
			(!entry.candidate.declaration.forkable ||
				!(persistedForks
					? persistedForks.has(pluginNodeIndexKey(owner))
					: state.forks.some((fork) => pluginNodeAddressEqual(fork, owner)))))
	) {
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
		(view) => configLookup(view.catalog, view.runtimeState.state, owner),
		options,
	)
}

export type ConfigRevisionNotice = Readonly<{
	managedRevision: string
	desiredRevision: number
	appliedRevision: number | null
}>
const configObservers = new WeakMap<
	Context,
	Map<string, Set<(notice: ConfigRevisionNotice) => void>>
>()

export function observePluginConfig(
	ctx: Context,
	owner: PluginNodeAddress,
	listener: (notice: ConfigRevisionNotice) => void,
): () => void {
	const key = pluginNodeIndexKey(owner)
	let nodes = configObservers.get(ctx.root)
	if (!nodes) {
		nodes = new Map()
		configObservers.set(ctx.root, nodes)
	}
	const listeners = nodes.get(key) ?? new Set()
	listeners.add(listener)
	nodes.set(key, listeners)
	try {
		const store = requireConfigService(ctx) as HostConfigStore
		listener({
			managedRevision: store.managedRevision,
			desiredRevision: store.getConfigRevision(owner),
			appliedRevision: store.getAppliedConfigRevision(owner),
		})
	} catch (error) {
		listeners.delete(listener)
		if (listeners.size === 0) nodes.delete(key)
		throw error
	}
	return () => {
		listeners.delete(listener)
		if (listeners.size === 0) nodes.delete(key)
	}
}
function announceConfig(ctx: Context, owner: PluginNodeAddress): void {
	const listeners = configObservers.get(ctx.root)?.get(pluginNodeIndexKey(owner))
	if (!listeners?.size) return
	const store = requireConfigService(ctx) as HostConfigStore
	const notice = Object.freeze({
		managedRevision: store.managedRevision,
		desiredRevision: store.getConfigRevision(owner),
		appliedRevision: store.getAppliedConfigRevision(owner),
	})
	for (const listener of listeners) {
		try {
			listener(notice)
		} catch (error) {
			ctx.logger.error('Config revision observer failed', { error })
		}
	}
}
export type ConfigAdoptionSource = 'file' | 'management' | 'plugin' | 'retry'
type ApplyFailure = NonNullable<HostPluginConfigResultOk['applyFailure']>
const recentAttempts = new WeakMap<
	Context,
	Map<string, { revision: number; source: ConfigAdoptionSource; failure?: ApplyFailure }>
>()
function configApplicationState(ctx: Context, owner: PluginNodeAddress) {
	const configService = requireConfigService(ctx) as HostConfigStore
	const desiredRevision = configService.getConfigRevision(owner)
	const appliedRevision = configService.getAppliedConfigRevision(owner)
	const last = recentAttempts.get(ctx.root)?.get(pluginNodeIndexKey(owner))
	return {
		...(last?.revision === desiredRevision ? { adoptionSource: last.source } : {}),
		...(last?.failure &&
		last.revision === desiredRevision &&
		appliedRevision !== desiredRevision &&
		requirePluginService(ctx).isRunning(owner)
			? { applyFailure: last.failure }
			: {}),
		desiredRevision,
		appliedRevision,
		application: !requirePluginService(ctx).isRunning(owner)
			? ('deferred' as const)
			: appliedRevision === desiredRevision
				? ('applied' as const)
				: ('saved-not-applied' as const),
	}
}

function inputSnapshot(
	store: HostConfigStore,
	owner: PluginNodeAddress,
	managed = store.getManagedInput(owner),
): HostConfigInputSnapshot {
	return Object.freeze({
		readonly: store.isReadonly,
		mode: store.getMode(owner),
		managedInput: managed,
		effectiveInput: snapshotConfigInput(store.composeConfig(owner, managed)),
		sources: store.getConfigSources(owner, managed),
		shadowedPaths: store.getShadowedPaths(owner, managed),
		managedRevision: store.managedRevision,
	})
}
function snapshot(
	store: HostConfigStore,
	owner: PluginNodeAddress,
	output: Readonly<Record<string, unknown>>,
	managed = store.getManagedInput(owner),
): ConfigValueResult {
	return Object.freeze({
		...inputSnapshot(store, owner, managed),
		config: immutableConfigRecord(output),
	})
}
function failure(error: unknown): HostPluginConfigResultErr {
	return {
		ok: false,
		code: error instanceof ConfigMutationRejectedError ? 'mutation_rejected' : 'invalid_input',
		state: 'unchanged',
		message: errorText(error),
	}
}
function changeInput(
	current: Readonly<Record<string, unknown>> | null,
	change: HostConfigMutation,
): Readonly<Record<string, unknown>> | null {
	assertDataObject(change, 'config mutation', ['set', 'remove'])
	if (change.remove !== undefined) assertConfigPaths(change.remove)
	const set = change.set === undefined ? undefined : snapshotConfigInput(change.set)
	const candidate = mergeRecord(undefined, current ?? undefined)
	const removed = removeConfigPaths(candidate, change.remove ?? [])
	const next = mergeRecord(candidate, set)
	if (Object.keys(next).length === 0 && (removed || (current === null && set === undefined)))
		return null
	return snapshotConfigInput(next)
}

export async function pluginConfigGet(
	ctx: Context,
	owner: PluginNodeAddress,
	options?: HostOperationOptions,
	expectedControl?: string | null | PluginConstructor,
): Promise<HostPluginConfigResult> {
	const coordinator = requirePluginHostCoordinator(ctx)
	return coordinator.runExclusive(
		'plugin-config-read',
		async (session) => {
			const store = requireConfigService(ctx) as HostConfigStore
			const lookup = configLookup(
				coordinator.catalogSnapshot(),
				session.runtimeStateSnapshot(),
				owner,
				expectedControl,
			)
			if (lookup.ok === false) return lookup
			let output: Readonly<Record<string, unknown>>
			try {
				output = await store.ensureValidated(owner, lookup.config)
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
			return {
				ok: true,
				persistence: { status: 'unchanged' },
				...snapshot(store, owner, output),
				...configApplicationState(ctx, owner),
			}
		},
		options,
	)
}
export async function pluginConfigValidate(
	ctx: Context,
	owner: PluginNodeAddress,
	change: HostConfigMutation,
	options?: HostOperationOptions,
	expectedControl?: string | null | PluginConstructor,
): Promise<HostPluginConfigResult> {
	const coordinator = requirePluginHostCoordinator(ctx)
	return coordinator.runExclusive(
		'plugin-config-read',
		async (session) => {
			const store = requireConfigService(ctx) as HostConfigStore
			const conflict = configRevisionConflict(
				store.managedRevision,
				options?.expectedManagedRevision,
			)
			if (conflict) return conflict
			const lookup = configLookup(
				coordinator.catalogSnapshot(),
				session.runtimeStateSnapshot(),
				owner,
				expectedControl,
			)
			if (lookup.ok === false) return lookup
			let managed: Readonly<Record<string, unknown>> | null
			try {
				managed = changeInput(store.getManagedInput(owner), change)
			} catch (error) {
				if (error instanceof TypeError) return failure(error)
				throw error
			}
			const validation = await store.validateEffective(
				owner,
				lookup.config,
				store.composeConfig(owner, managed),
			)
			if (validation.ok === false)
				return {
					ok: false,
					code: 'validation_failed',
					state: 'unchanged',
					message: 'Validation failed.',
					errors: validation.errors,
					...inputSnapshot(store, owner, managed),
				}
			return {
				ok: true,
				persistence: { status: 'unchanged' },
				...snapshot(store, owner, validation.output, managed),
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
			applyFailure: {
				code: 'listener_not_registered' | 'listener_failed' | 'generation_changed'
				message: string
			}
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
	build: (
		current: Readonly<Record<string, unknown>> | null,
	) => Readonly<Record<string, unknown>> | null,
	options?: HostOperationOptions,
	expectedControl?: string | null | PluginConstructor,
	source: ConfigAdoptionSource = 'management',
): Promise<HostPluginConfigResult> {
	const coordinator = requirePluginHostCoordinator(ctx)
	return coordinator.runExclusive(
		reason,
		async (session) => {
			const store = requireConfigService(ctx) as HostConfigStore
			const conflict = configRevisionConflict(
				store.managedRevision,
				options?.expectedManagedRevision,
			)
			if (conflict) return conflict
			const lookup = configLookup(
				coordinator.catalogSnapshot(),
				session.runtimeStateSnapshot(),
				owner,
				expectedControl,
			)
			if (lookup.ok === false) return lookup
			let managed: Readonly<Record<string, unknown>> | null
			try {
				store.assertManagedMutation()
				managed = build(store.getManagedInput(owner))
			} catch (error) {
				if (error instanceof TypeError || error instanceof ConfigMutationRejectedError)
					return failure(error)
				throw error
			}
			const effective = store.composeConfig(owner, managed)
			const validation = await store.validateEffective(owner, lookup.config, effective)
			if (validation.ok === false)
				return {
					ok: false,
					code: 'validation_failed',
					state: 'unchanged',
					message: 'Validation failed.',
					errors: validation.errors,
					...inputSnapshot(store, owner, managed),
				}
			await prepareConfigValue(managed)
			options?.signal?.throwIfAborted()
			const staged = store.stageManagedConfig({
				owner,
				authority: lookup.config,
				expectedRevision: store.getConfigRevision(owner),
				value: validation.output,
				managed,
			})
			try {
				await store.flush()
			} catch (error) {
				store.discardManagedConfig(staged)
				if (error instanceof DeploymentRevisionConflict)
					return {
						ok: false,
						code: 'revision_conflict',
						state: 'unchanged',
						message: error.message,
						managedRevision: store.managedRevision,
					}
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
				: configApplicationState(ctx, owner)
			if (staged.changed || staged.desiredChanged) announceConfig(ctx, owner)
			return {
				ok: true,
				persistence: staged.changed
					? { status: 'confirmed', retention: store.retention }
					: { status: 'unchanged' },
				...snapshot(store, owner, output),
				...configApplicationState(ctx, owner),
				...applied,
			}
		},
		options,
	)
}

function configRevisionConflict(
	managedRevision: string,
	expected: string | undefined,
): Extract<HostPluginConfigResultErr, { code: 'revision_conflict' }> | undefined {
	if (expected === undefined || expected === managedRevision) return undefined
	return {
		ok: false,
		code: 'revision_conflict',
		state: 'unchanged',
		message: 'Managed config changed; refresh before editing.',
		managedRevision,
	}
}

/** External documents are validated completely before publishing any raw input or output. */
export async function reloadSavedConfig(
	ctx: Context,
	catalogSnapshot: () => PluginCatalogSnapshot,
	mode: 'observe' | 'adopt' | 'initial' = 'observe',
): Promise<void> {
	const coordinator = requirePluginHostCoordinator(ctx)
	await coordinator.runExclusive('config-file-reload', async (session) => {
		const store = requireConfigService(ctx) as HostConfigStore
		try {
			const document = await store.readExternal(mode === 'adopt', mode === 'initial')
			if (!document) return
			await prepareConfigValue(document.records)
			const policy = requireHostStateStore(ctx)
			const changedPolicy = !configValueEqual(policy.managedSnapshot(), document.policy)
			if (mode !== 'initial' && !changedPolicy && store.matchesManaged(document.records)) {
				store.acceptExternal(document, [])
				return
			}
			const state = changedPolicy
				? policy.effectiveSnapshot(document.policy)
				: session.runtimeStateSnapshot()
			const catalog = catalogSnapshot()
			const forks = new Set(state.forks.map(pluginNodeIndexKey))
			const recordIndex = new Map(
				document.records.map((record) => [pluginNodeIndexKey(record.owner), record.config]),
			)
			const owners = new Map(
				[...store.getManagedRecords(), ...document.records].map((entry) => [
					pluginNodeIndexKey(entry.owner),
					entry.owner,
				]),
			)
			const validated: Parameters<HostConfigStore['acceptExternal']>[1][number][] = []
			for (const owner of owners.values()) {
				const lookup = configLookup(catalog, state, owner, undefined, forks)
				if (lookup.ok === false) continue
				const managed = recordIndex.get(pluginNodeIndexKey(owner)) ?? null
				const effective = store.composeConfig(owner, managed)
				const previous = store.composeConfig(owner)
				await Promise.all([prepareConfigValue(previous), prepareConfigValue(effective)])
				if (
					configValueEqual(previous, effective) &&
					store.tryGetValidatedConfig(owner, lookup.config)
				)
					continue
				const result = await store.validateEffective(owner, lookup.config, effective)
				if (result.ok === false) {
					const ref = formatPluginNodeReference(owner)
					const issue = Object.values(result.errors).flatMap((group) =>
						Object.values(group).flat(),
					)[0]
					const at = document.locate(['pluginNodes', ref, 'config', ...(issue?.path ?? [])])
					throw new Error(
						`[host:config] External document rejected by a Plugin config schema at pluxel.yaml:${at?.line ?? 1}:${at?.column ?? 1} (${ref} ${issue?.path.join('.') ?? ''}): ${issue?.message ?? 'invalid configuration'}`,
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
			const observers = configObservers.get(ctx.root)
			const changedOwners = observers
				? [...owners.values()].filter(
						(owner) =>
							observers.has(pluginNodeIndexKey(owner)) &&
							!configValueEqual(
								store.getManagedInput(owner),
								recordIndex.get(pluginNodeIndexKey(owner)) ?? null,
							),
					)
				: []
			let updates: ReturnType<HostConfigStore['acceptExternal']> = []
			if (changedPolicy) {
				await policy.adoptExternalPolicy(document.policy, () =>
					session.update({
						policyInput: document.policy,
						reason: 'deployment-file-adopt',
						onGraphCommitted() {
							updates = store.acceptExternal(document, validated)
						},
					}),
				)
			} else updates = store.acceptExternal(document, validated)
			for (const update of updates)
				await applyDesiredConfig(
					ctx,
					update.owner,
					session,
					update.snapshot,
					update.revision,
					'file',
				)
			for (const owner of new Map(
				[...changedOwners, ...updates.map((u) => u.owner)].map((address) => [
					pluginNodeIndexKey(address),
					address,
				]),
			).values())
				announceConfig(ctx, owner)
		} catch (error) {
			store.rejectExternal(error)
			throw error
		}
	})
}
export async function pluginConfigPatch(
	ctx: Context,
	owner: PluginNodeAddress,
	change: HostConfigMutation,
	options?: HostOperationOptions,
	expectedControl?: string | null | PluginConstructor,
): Promise<HostPluginConfigResult> {
	return mutatePluginConfig(
		ctx,
		owner,
		'plugin-config-patch',
		(current) => changeInput(current, change),
		options,
		expectedControl,
	)
}
export async function pluginConfigApply(
	ctx: Context,
	owner: PluginNodeAddress,
	expectedDesiredRevision: number,
	options?: HostOperationOptions,
	expectedControl?: string | null | PluginConstructor,
): Promise<HostPluginConfigResult> {
	const coordinator = requirePluginHostCoordinator(ctx)
	return coordinator.runExclusive(
		'plugin-config-apply',
		async (session) => {
			const store = requireConfigService(ctx) as HostConfigStore
			const lookup = configLookup(
				coordinator.catalogSnapshot(),
				session.runtimeStateSnapshot(),
				owner,
				expectedControl,
			)
			if (lookup.ok === false) return lookup
			const revision = store.getConfigRevision(owner)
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
					managedRevision: store.managedRevision,
				}
			const output = store.tryGetValidatedConfig(owner, lookup.config)
			if (!output)
				return {
					ok: false,
					code: 'mutation_rejected',
					state: 'unchanged',
					message: 'Read the current validated configuration before applying.',
				}
			const application =
				store.getAppliedConfigRevision(owner) === revision
					? configApplicationState(ctx, owner)
					: await applyDesiredConfig(ctx, owner, session, output, revision, 'retry')
			if ('report' in application) announceConfig(ctx, owner)
			return {
				ok: true,
				...snapshot(store, owner, output),
				...configApplicationState(ctx, owner),
				...application,
				persistence: { status: 'unchanged' },
			}
		},
		options,
	)
}

export async function accessOwnPluginConfig(
	ctx: Context,
	scope: PluginConfigAccess,
	change?: PluginConfigChange,
	expectedManagedRevision?: string,
): Promise<PluginOwnConfigResult<Record<string, unknown>>> {
	const owner = scope.owner.pluginInfo?.nodeAddress
	if (!owner || scope.signal.aborted)
		return {
			ok: false,
			code: 'generation_changed',
			message: 'Plugin generation has been withdrawn.',
		}
	// A borrowed Plugin cannot wait behind the coordinator that may be draining it.
	if (!requirePluginHostCoordinator(ctx).readCommittedIfIdle(() => true))
		return {
			ok: false,
			code: 'host_busy',
			message: 'The Host is coordinating another operation. Reread after completion.',
		}
	const options = { signal: scope.signal, expectedManagedRevision }
	let patch: HostConfigMutation | undefined
	if (change) {
		try {
			assertDataObject(change, 'plugin config mutation', ['set', 'remove'])
			const set = change.set === undefined ? undefined : snapshotConfigInput(change.set)
			if (change.remove !== undefined) assertConfigPaths(change.remove)
			if (
				Object.keys(set ?? {}).some((k) => scope.childKeys.has(k)) ||
				change.remove?.some((path) => scope.childKeys.has(path[0]!))
			)
				return {
					ok: false,
					code: 'mutation_rejected',
					message: 'Cannot edit a child Part declaration.',
				}
			patch = {
				...(set === undefined
					? {}
					: {
							set: scope.path.reduceRight<Record<string, unknown>>(
								(value, key) => ({ [key]: value }),
								set,
							),
						}),
				...(change.remove === undefined
					? {}
					: { remove: change.remove.map((path) => [...scope.path, ...path]) }),
			}
		} catch (error) {
			if (error instanceof TypeError)
				return { ok: false, code: 'invalid_input', message: error.message }
			throw error
		}
	}
	let result: HostPluginConfigResult
	try {
		result = patch
			? await mutatePluginConfig(
					ctx,
					owner,
					'plugin-config-patch',
					(current) => changeInput(current, patch!),
					options,
					undefined,
					'plugin',
				)
			: await pluginConfigGet(ctx, owner, options)
	} catch (error) {
		if (scope.signal.aborted)
			return {
				ok: false,
				code: 'generation_changed',
				message: 'Plugin generation was withdrawn before submission.',
			}
		throw error
	}
	if (result.ok === false)
		return {
			ok: false,
			code: result.code,
			message:
				result.code === 'validation_failed'
					? 'Composite configuration failed validation.'
					: result.message,
		}
	let value: unknown = result.config
	for (const key of scope.path) value = (value as Record<string, unknown> | undefined)?.[key]
	const own = Object.fromEntries(
		Object.entries(value ?? {}).filter(([key]) => !scope.childKeys.has(key)),
	)
	return {
		ok: true,
		config: immutableConfigRecord(own),
		managedRevision: result.managedRevision,
		desiredRevision: result.desiredRevision,
		appliedRevision: result.appliedRevision,
		application: result.application,
		persistence: result.persistence,
	}
}
export async function pluginConfigReset(
	ctx: Context,
	owner: PluginNodeAddress,
	paths?: readonly (readonly string[])[],
	options?: HostOperationOptions,
	expectedControl?: string | null | PluginConstructor,
): Promise<HostPluginConfigResult> {
	if (paths?.length === 0) return pluginConfigGet(ctx, owner, options, expectedControl)
	return mutatePluginConfig(
		ctx,
		owner,
		'plugin-config-reset',
		(current) => (paths === undefined ? null : changeInput(current, { remove: paths })),
		options,
		expectedControl,
	)
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error)
}
