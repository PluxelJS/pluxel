import {
	DetachedPluginTargetError,
	type Context,
	type PluginDefaultNodeTarget,
	type PluginDefinitionTarget,
} from '@pluxel/core'
import type { PluginCatalogSnapshot } from './catalog'
import {
	HostPolicyPersistenceError,
	PluginGraphRejectedError,
	type HostOperationOptions,
	type PluginApplyReport,
} from './coordinator'
import { requirePluginHostCoordinator } from './install'
import { validateHostPolicyChange, HostPolicyMutationRejectedError } from './mutation'
import type {
	HostAutoStartChoiceInput,
	HostDependencyOverrideInput,
	HostPolicyInput,
	HostPolicyPatch,
	HostPolicyResetTargetInput,
} from './policy'
import {
	applyHostPolicyPatch,
	canonicalHostPolicyPatch,
	HostPolicyInputError,
	parsePolicyDefinitionTarget,
	parsePolicyNodeTarget,
	parsePolicyRecord,
	type CanonicalHostPolicyPatch,
} from './policy-input'
import { hostPolicyInputEqual } from './policy-equality'
import { hostGraphPolicyPatch, type HostGraphPolicyPatch } from './state'
import {
	HostPolicyReadOnlyError,
	HostPolicyRevisionConflictError,
	type HostPolicySnapshot,
	type HostPolicyStore,
} from './state-store'
import type { HostPersistenceResult } from './persistence'
import { DeploymentEditError } from './document-storage'

export type HostPolicyResult<TReport = PluginApplyReport> =
	| (HostPolicySnapshot &
			Readonly<{
				ok: true
				persistence: Exclude<HostPersistenceResult, Readonly<{ status: 'unknown' }>>
				report?: TReport
			}>)
	| Readonly<{
			ok: false
			code: 'invalid_input' | 'validation_failed' | 'mutation_rejected'
			state: 'unchanged'
			message: string
			persistence: Readonly<{ status: 'unchanged' }>
	  }>
	| Readonly<{
			ok: false
			code: 'revision_conflict'
			state: 'unchanged'
			message: string
			managedRevision: string
			persistence: Readonly<{ status: 'unchanged' }>
	  }>
	| Readonly<{
			ok: false
			code: 'persistence_failed'
			state: 'unknown'
			message: string
			persistence: Readonly<{ status: 'unknown' }>
	  }>

export interface HostPolicy {
	get(options?: Pick<HostOperationOptions, 'signal'>): Promise<HostPolicyResult>
	validate(values: HostPolicyPatch, options?: HostOperationOptions): Promise<HostPolicyResult>
	patch(values: HostPolicyPatch, options?: HostOperationOptions): Promise<HostPolicyResult>
	reset(
		keys?: readonly HostPolicyResetTargetInput[],
		options?: HostOperationOptions,
	): Promise<HostPolicyResult>
	setAutoStart(
		input: HostAutoStartChoiceInput,
		options?: HostOperationOptions,
	): Promise<HostPolicyResult>
	setProviderDefault(
		input: Readonly<{ token: PluginDefinitionTarget; provider: PluginDefaultNodeTarget | null }>,
		options?: HostOperationOptions,
	): Promise<HostPolicyResult>
	setDependencyOverride(
		input: HostDependencyOverrideInput,
		options?: HostOperationOptions,
	): Promise<HostPolicyResult>
}

export function createHostPolicy(
	ctx: Context,
	store: HostPolicyStore,
	catalogFallback?: () => PluginCatalogSnapshot,
): HostPolicy {
	const coordinator = requirePluginHostCoordinator(ctx)
	const result = (
		input = store.managedSnapshot(),
		report?: PluginApplyReport,
	): HostPolicyResult => {
		const persistence = report?.persistence ?? Object.freeze({ status: 'unchanged' as const })
		if (persistence.status === 'unknown') {
			return Object.freeze({
				ok: false as const,
				code: 'persistence_failed' as const,
				state: 'unknown' as const,
				persistence: Object.freeze({ status: 'unknown' as const }),
				message: 'Policy persistence outcome is unknown',
			})
		}
		return Object.freeze({
			ok: true as const,
			...store.configurationSnapshot(input),
			persistence,
			...(report ? { report } : {}),
		})
	}
	const mutate = async (
		candidate: (current: HostPolicyInput) => HostPolicyInput,
		options?: HostOperationOptions,
	): Promise<HostPolicyResult> => {
		try {
			return await coordinator.runExclusive(
				'policy-edit',
				async (session) => {
					store.assertManagedRevision(options?.expectedManagedRevision)
					const input = candidate(store.managedSnapshot())
					if (hostPolicyInputEqual(input, store.managedSnapshot())) return result()
					store.assertMutable()
					const report = await session.update({ policyInput: input, reason: 'policy-edit' })
					return result(store.managedSnapshot(), report)
				},
				options,
			)
		} catch (error) {
			if (error instanceof DetachedPluginTargetError) throw error
			if (options?.signal?.aborted && error === options.signal.reason) throw error
			return failure(error)
		}
	}
	const mutateAction = async (
		buildPatch: () => HostGraphPolicyPatch,
		reason: string,
		options?: HostOperationOptions,
	): Promise<HostPolicyResult> => {
		let patch: HostGraphPolicyPatch
		try {
			patch = buildPatch()
		} catch (error) {
			if (error instanceof DetachedPluginTargetError) throw error
			return failure(error)
		}
		try {
			return await coordinator.runExclusive(
				reason,
				async (session) => {
					store.assertManagedRevision(options?.expectedManagedRevision)
					const report = await session.update({
						graphPolicyPatch: patch,
						reason,
						mode: 'live',
					})
					return result(store.managedSnapshot(), report)
				},
				options,
			)
		} catch (error) {
			if (error instanceof DetachedPluginTargetError) throw error
			if (options?.signal?.aborted && error === options.signal.reason) throw error
			return failure(error)
		}
	}
	const patch = async (
		values: HostPolicyPatch,
		options?: HostOperationOptions,
	): Promise<HostPolicyResult> => {
		let edit: CanonicalHostPolicyPatch
		try {
			edit = canonicalHostPolicyPatch(values)
		} catch (error) {
			if (error instanceof DetachedPluginTargetError) throw error
			return failure(error)
		}
		return mutate((current) => applyHostPolicyPatch(current, edit), options)
	}
	return Object.freeze({
		get: (options?: Pick<HostOperationOptions, 'signal'>) =>
			coordinator.readCommitted(() => result(), options),
		async validate(values: HostPolicyPatch, options?: HostOperationOptions) {
			try {
				const edit = canonicalHostPolicyPatch(values)
				return await coordinator.readCommitted((view) => {
					store.assertManagedRevision(options?.expectedManagedRevision)
					const input = applyHostPolicyPatch(store.managedSnapshot(), edit)
					const catalog =
						view.catalog.revision === 0 && catalogFallback ? catalogFallback() : view.catalog
					validateHostPolicyChange(
						catalog,
						view.graphPolicy.snapshot,
						store.effectiveSnapshot(input),
					)
					return result(input)
				}, options)
			} catch (error) {
				if (error instanceof DetachedPluginTargetError) throw error
				if (options?.signal?.aborted && error === options.signal.reason) throw error
				return failure(error)
			}
		},
		patch,
		reset(keys?: readonly HostPolicyResetTargetInput[], options?: HostOperationOptions) {
			return keys === undefined
				? mutate(() => Object.freeze({}), options)
				: patch({ reset: keys }, options)
		},
		setAutoStart(input: HostAutoStartChoiceInput, options?: HostOperationOptions) {
			return mutateAction(
				() => {
					const record = parsePolicyRecord(input, 'policy.setAutoStart', ['node', 'autoStart'])
					if (typeof record.autoStart !== 'boolean')
						throw new HostPolicyInputError('[HostPolicyStore] autoStart must be a boolean')
					const node = parsePolicyNodeTarget(record.node, 'policy.setAutoStart.node')
					return hostGraphPolicyPatch({
						type: 'set-auto-start',
						node,
						autoStart: record.autoStart,
					})
				},
				'plugin-auto-start-set',
				options,
			)
		},
		setProviderDefault(
			input: Readonly<{ token: PluginDefinitionTarget; provider: PluginDefaultNodeTarget | null }>,
			options?: HostOperationOptions,
		) {
			return mutateAction(
				() => {
					const record = parsePolicyRecord(input, 'policy.setProviderDefault', [
						'token',
						'provider',
					])
					const token = parsePolicyDefinitionTarget(record.token, 'policy.setProviderDefault.token')
					const provider =
						record.provider === null
							? null
							: parsePolicyNodeTarget(record.provider, 'policy.setProviderDefault.provider')
					return hostGraphPolicyPatch({ type: 'set-provider-default', token, provider })
				},
				'plugin-provider-default-set',
				options,
			)
		},
		setDependencyOverride(input: HostDependencyOverrideInput, options?: HostOperationOptions) {
			return mutateAction(
				() => {
					const record = parsePolicyRecord(input, 'policy.setDependencyOverride', [
						'consumer',
						'token',
						'provider',
					])
					const consumer = parsePolicyNodeTarget(
						record.consumer,
						'policy.setDependencyOverride.consumer',
					)
					const token = parsePolicyDefinitionTarget(
						record.token,
						'policy.setDependencyOverride.token',
					)
					const provider =
						record.provider === null
							? null
							: parsePolicyNodeTarget(record.provider, 'policy.setDependencyOverride.provider')
					return hostGraphPolicyPatch({
						type: 'set-dependency-override',
						consumer,
						token,
						provider,
					})
				},
				'plugin-dependency-override-set',
				options,
			)
		},
	})
}

function failure(error: unknown): HostPolicyResult {
	const unchanged = {
		ok: false as const,
		state: 'unchanged' as const,
		persistence: Object.freeze({ status: 'unchanged' as const }),
	}
	if (error instanceof HostPolicyRevisionConflictError)
		return Object.freeze({
			...unchanged,
			code: 'revision_conflict',
			message: error.message,
			managedRevision: error.managedRevision,
		})
	if (error instanceof HostPolicyReadOnlyError)
		return Object.freeze({ ...unchanged, code: 'mutation_rejected', message: error.message })
	if (error instanceof HostPolicyPersistenceError)
		return Object.freeze({
			ok: false,
			code: 'persistence_failed',
			state: 'unknown',
			persistence: Object.freeze({ status: 'unknown' }),
			message: error.message,
		})
	if (error instanceof HostPolicyMutationRejectedError || error instanceof PluginGraphRejectedError)
		return Object.freeze({ ...unchanged, code: 'validation_failed', message: error.message })
	if (error instanceof HostPolicyInputError || error instanceof DeploymentEditError)
		return Object.freeze({ ...unchanged, code: 'invalid_input', message: error.message })
	throw error
}
