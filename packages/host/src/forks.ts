import { ConfigValidationError } from '@pluxel/core/services'
import { VaultError } from '@pluxel/core/vault'
import { assertDataObject, snapshotConfigInput } from './config-records'
import { pluginCatalogEntry } from './catalog'
import { removeHostNodeMetadata } from './services'
import { clearLoggingPolicy } from '@pluxel/core/logging/internal'
import { HostPolicyRevisionConflictError, HostPolicyReadOnlyError } from './state-store'
import { ConfigMutationRejectedError, HostPolicyMutationRejectedError } from './mutation'
import { hostGraphPolicyPatch } from './state'
import { requirePluginHostCoordinator, requireHostPolicyStore } from './install'
import {
	DetachedPluginTargetError,
	pluginNodeIndexKey,
	type ConfigInputPatch,
	type Context,
	type PluginDefinitionAddress,
	type PluginDefinitionTarget,
	type PluginForkNodeAddress,
	type PluginForkNodeTarget,
	type PluginNodeAddress,
	type PluginNodeTarget,
} from '@pluxel/core'
import {
	configValueEqual,
	prepareConfigValue,
	clearOutboundHttpNode,
	requireConfigService,
	requirePluginService,
	resolveDefinitionTarget,
	resolveNodeTarget,
	type PluginTargetConfigInput,
} from '@pluxel/core/internal'
import {
	PluginGraphRejectedError,
	HostPolicyPersistenceError,
	type HostOperationOptions,
	type PluginApplyReport,
} from './coordinator'
import { indexHostGraphPolicy } from './state-helpers'
import { configRevisionConflict, type HostConfigStore } from './config-store'
import { DeploymentEditError } from './document-storage'

class ForkMetadataPersistenceError extends Error {
	override readonly name = 'ForkMetadataPersistenceError'
	readonly code = 'fork_metadata_persistence_failed' as const
	constructor(
		public readonly backend: 'services' | 'logging' | 'outbound-http',
		cause: unknown,
	) {
		super(`[host:fork] failed to persist ${backend} metadata cleanup`, { cause })
	}
}

export type HostForkEnsureResult =
	| Readonly<{
			ok: false
			code: 'invalid_config'
			state: 'unchanged'
			message: string
			errors?: import('@pluxel/core/services').ConfigValidationErrors
	  }>
	| Readonly<{
			ok: true
			status: 'applied' | 'deferred'
			node: PluginForkNodeAddress
			report: PluginApplyReport
	  }>
	| Readonly<{
			ok: false
			code: 'policy_revision_conflict' | 'config_revision_conflict'
			state: 'unchanged'
			message: string
			managedRevision: string
	  }>
	| Readonly<{
			ok: false
			code:
				| 'fork_config_mismatch'
				| 'mutation_rejected'
				| 'invalid_fork_address'
				| 'policy_shadowed'
				| 'definition_unavailable'
				| 'not_forkable'
				| 'unlock_required'
				| 'consumer_unavailable'
				| 'provider_unavailable'
				| 'requirement_not_found'
				| 'provider_incompatible'
				| 'graph_rejected'
			state: 'unchanged'
			message: string
	  }>
	| Readonly<{
			ok: false
			code: 'persistence_failed'
			state: 'unknown'
			message: string
	  }>

export type HostForkRemoveResult =
	| Readonly<{
			ok: false
			code: 'mutation_rejected' | 'unlock_required'
			state: 'unchanged'
			message: string
	  }>
	| Readonly<{
			ok: true
			status: 'removed' | 'removed-with-lifecycle-issues'
			node: PluginForkNodeAddress
			report: PluginApplyReport
	  }>
	| Readonly<{ ok: true; status: 'already-absent'; node: PluginForkNodeAddress }>
	| Readonly<{
			ok: false
			code: 'policy_revision_conflict' | 'config_revision_conflict'
			state: 'unchanged'
			message: string
			managedRevision: string
	  }>
	| Readonly<{
			ok: false
			code: 'fork_referenced'
			state: 'unchanged'
			references: readonly Readonly<{
				consumer: PluginNodeAddress
				token: PluginDefinitionAddress
			}>[]
			message: string
	  }>
	| Readonly<{
			ok: false
			code: 'invalid_fork_address' | 'invalid_input' | 'graph_rejected' | 'policy_shadowed'
			state: 'unchanged'
			message: string
	  }>
	| Readonly<{
			ok: false
			code: 'persistence_failed'
			state: 'retained' | 'stopped-retained' | 'unknown'
			node: PluginForkNodeAddress
			report?: PluginApplyReport
			message: string
	  }>

export type HostForkRemoveOptions = HostOperationOptions &
	Readonly<{
		/** Conditional baseline for fork configuration, independent of the policy managed revision. */
		expectedConfigManagedRevision?: string
	}>

export type HostForkEnsureOptions<TTarget extends PluginForkNodeTarget = PluginForkNodeTarget> =
	HostForkRemoveOptions &
		Readonly<{
			/** Omitted preserves existing policy; a new fork remains disabled for auto-start. */
			autoStart?: boolean
			/** Sparse initial input for a newly persisted fork. */
			config?: [PluginTargetConfigInput<TTarget>] extends [never]
				? never
				: ConfigInputPatch<PluginTargetConfigInput<TTarget>> & object
			selectFor?: Readonly<{
				consumer: PluginNodeTarget
				token: PluginDefinitionTarget
			}>
		}>

export async function ensureFork<TTarget extends PluginForkNodeTarget = PluginForkNodeTarget>(
	ctx: Context,
	fork: TTarget,
	options?: NoInfer<HostForkEnsureOptions<TTarget>>,
): Promise<HostForkEnsureResult> {
	const resolvedOptions = (options ?? {}) as HostForkEnsureOptions
	const node = parseForkAddress(fork)
	if (!node) return invalidFork('Invalid fork node address')
	const coordinator = requirePluginHostCoordinator(ctx)
	try {
		const selectFor =
			resolvedOptions.selectFor === undefined
				? undefined
				: (() => {
						assertDataObject(resolvedOptions.selectFor, 'fork ensure selectFor', [
							'consumer',
							'token',
						])
						return {
							consumer: resolveNodeTarget(resolvedOptions.selectFor.consumer).address,
							token: resolveDefinitionTarget(resolvedOptions.selectFor.token),
						}
					})()
		const patch = hostGraphPolicyPatch(
			{ type: 'ensure-fork', node },
			...(resolvedOptions.autoStart === undefined
				? []
				: [{ type: 'set-auto-start' as const, node, autoStart: resolvedOptions.autoStart }]),
			...(selectFor
				? [
						{
							type: 'set-dependency-override' as const,
							consumer: selectFor.consumer,
							token: selectFor.token,
							provider: node,
						},
					]
				: []),
		)
		return await coordinator.runExclusive(
			'fork-ensure',
			async (session): Promise<HostForkEnsureResult> => {
				session.validateGraphPolicyPatch(patch, resolvedOptions.expectedManagedRevision)
				const store = requireConfigService(ctx) as HostConfigStore
				const conflict = configRevisionConflict(
					store.managedRevisionFor(node),
					resolvedOptions.expectedConfigManagedRevision,
				)
				if (conflict)
					return Object.freeze({
						ok: false as const,
						code: 'config_revision_conflict' as const,
						state: 'unchanged' as const,
						message: conflict.message,
						managedRevision: conflict.managedRevision,
					})
				const update = (onGraphCommitted?: () => void) =>
					session.update({
						graphPolicyPatch: patch,
						reason: 'fork-ensure',
						mode: 'live',
						onGraphCommitted,
					})
				let report: PluginApplyReport
				if (resolvedOptions.config === undefined) report = await update()
				else {
					const { catalog, graphPolicy } = session.state()
					const authority = pluginCatalogEntry(catalog, node.definition)?.candidate.declaration
						.config
					if (!authority)
						return Object.freeze({
							ok: false as const,
							code: 'invalid_config' as const,
							state: 'unchanged' as const,
							message: 'Fork has no configuration declaration',
						})
					let managed: Readonly<Record<string, unknown>>
					try {
						managed = snapshotConfigInput(resolvedOptions.config)
					} catch (error) {
						return Object.freeze({
							ok: false as const,
							code: 'invalid_config' as const,
							state: 'unchanged' as const,
							message: error instanceof Error ? error.message : String(error),
						})
					}
					const existing = indexHostGraphPolicy(graphPolicy.snapshot).forkNodeKeys.has(
						pluginNodeIndexKey(node),
					)
					const candidate = await store.prepareConfigEdit(node, authority, { managed })
					if (existing) {
						const saved = store.getManagedInput(node)
						await Promise.all([prepareConfigValue(managed), prepareConfigValue(saved)])
						if (
							(!(saved === null && Object.keys(managed).length === 0) &&
								!configValueEqual(saved, candidate.managed)) ||
							!configValueEqual(
								Object.fromEntries(candidate.change.before),
								Object.fromEntries(candidate.change.after),
							)
						)
							return Object.freeze({
								ok: false as const,
								code: 'fork_config_mismatch' as const,
								state: 'unchanged' as const,
								message: 'Fork already exists with different initial input',
							})
						report = await update()
					} else {
						const result = await store.validateEffective(node, authority, candidate.effective)
						if (result.ok === false)
							return Object.freeze({
								ok: false as const,
								code: 'invalid_config' as const,
								state: 'unchanged' as const,
								message: 'Invalid initial fork configuration',
								errors: result.errors,
							})
						const transaction = store.stageManagedConfig({
							owner: node,
							authority,
							managed: candidate.managed,
							candidate,
							value: result.output,
							expectedRevision: store.getConfigRevision(node),
						})
						try {
							report = await store.flushForkConfig(transaction, () =>
								requireHostPolicyStore(ctx).withInitialForkConfig(
									{ owner: node, config: candidate.managed ?? {} },
									() =>
										update(() => {
											store.confirmManagedConfig(transaction)
											store.notifyConfig(node)
										}),
								),
							)
						} finally {
							store.discardManagedConfig(transaction)
						}
					}
				}
				return Object.freeze({
					ok: true as const,
					status: requirePluginService(ctx).isRunning(node)
						? ('applied' as const)
						: ('deferred' as const),
					node,
					report,
				})
			},
			resolvedOptions,
		)
	} catch (error) {
		return forkMutationFailure(error)
	}
}

export async function removeFork(
	ctx: Context,
	fork: PluginForkNodeTarget,
	options?: HostForkRemoveOptions,
): Promise<HostForkRemoveResult> {
	const node = parseForkAddress(fork)
	if (!node) return invalidFork('Invalid fork node address')
	const coordinator = requirePluginHostCoordinator(ctx)
	let stopReport: PluginApplyReport | undefined
	let phase: 'admission' | 'stop' | 'metadata' | 'remove' = 'admission'
	try {
		return await coordinator.runExclusive(
			'fork-remove',
			async (session): Promise<HostForkRemoveResult> => {
				const removalPatch = hostGraphPolicyPatch(
					{ type: 'remove-node-policy', node },
					{ type: 'remove-fork', node },
				)
				session.validateGraphPolicyPatch(removalPatch, options?.expectedManagedRevision)
				const store = requireConfigService(ctx) as HostConfigStore
				const conflict = configRevisionConflict(
					store.managedRevisionFor(node),
					options?.expectedConfigManagedRevision,
				)
				if (conflict)
					return Object.freeze({
						ok: false as const,
						code: 'config_revision_conflict' as const,
						state: 'unchanged' as const,
						message: conflict.message,
						managedRevision: conflict.managedRevision,
					})
				const state = session.state().graphPolicy.snapshot
				if (!indexHostGraphPolicy(state).forkNodeKeys.has(pluginNodeIndexKey(node))) {
					await store.removeForkSecrets(node, async (): Promise<void> => undefined)
					return Object.freeze({ ok: true as const, status: 'already-absent' as const, node })
				}
				await store.checkForkSecretRemoval(node)
				// Reject readonly metadata before stopping a generation.
				store.assertManagedMutation()
				phase = 'stop'
				stopReport = await session.update({
					lifecycleCommands: [{ address: node, desiredState: 'stopped' }],
					reason: 'fork-remove-stop',
					mode: 'live',
				})
				phase = 'metadata'
				try {
					await removeHostNodeMetadata(ctx.root, node)
				} catch (error) {
					throw new ForkMetadataPersistenceError('services', error)
				}
				const logging = ctx.root.logging
				if (logging !== undefined) {
					try {
						await clearLoggingPolicy(logging, node)
					} catch (error) {
						throw new ForkMetadataPersistenceError('logging', error)
					}
				}
				try {
					await clearOutboundHttpNode(ctx.root, node)
				} catch (error) {
					throw new ForkMetadataPersistenceError('outbound-http', error)
				}
				phase = 'remove'
				const finalReport = await store.removeForkSecrets(node, () =>
					requireHostPolicyStore(ctx).withRemovedForkConfig(node, () =>
						session.update({
							graphPolicyPatch: removalPatch,
							reason: 'fork-remove-metadata',
							mode: 'live',
							onGraphCommitted: () => store.confirmConfigRemoval(node),
						}),
					),
				)
				const report = combineRemovalReports(stopReport, finalReport)
				return Object.freeze({
					ok: true as const,
					status: hasDrainIssues(stopReport)
						? ('removed-with-lifecycle-issues' as const)
						: ('removed' as const),
					node,
					report,
				})
			},
			options,
		)
	} catch (error) {
		if (error instanceof VaultError && error.code === 'missing_identity')
			return Object.freeze({
				ok: false as const,
				code: 'unlock_required' as const,
				state: 'unchanged' as const,
				message: error.message,
			})
		return removeFailure(
			error,
			node,
			phase === 'admission' ? 'retained' : phase === 'metadata' ? 'stopped-retained' : 'unknown',
			stopReport,
		)
	}
}

function parseForkAddress(input: unknown): PluginForkNodeAddress | undefined {
	try {
		const parsed = resolveNodeTarget(input as PluginNodeTarget).address
		return parsed.variant === 'fork' ? parsed : undefined
	} catch (error) {
		if (error instanceof DetachedPluginTargetError) throw error
		return undefined
	}
}

function invalidFork(message: string): HostForkEnsureResult & HostForkRemoveResult {
	return Object.freeze({
		ok: false as const,
		code: 'invalid_fork_address' as const,
		state: 'unchanged' as const,
		message,
	})
}

function forkMutationFailure(error: unknown): HostForkEnsureResult {
	if (error instanceof VaultError && error.code === 'missing_identity')
		return Object.freeze({
			ok: false as const,
			code: 'unlock_required' as const,
			state: 'unchanged' as const,
			message: error.message,
		})
	if (error instanceof ConfigValidationError)
		return Object.freeze({
			ok: false as const,
			code: 'invalid_config' as const,
			state: 'unchanged' as const,
			message: error.message,
			errors: error.errors,
		})
	if (error instanceof DeploymentEditError)
		return Object.freeze({
			ok: false as const,
			code: 'invalid_config' as const,
			state: 'unchanged' as const,
			message: error.message,
		})
	if (error instanceof ConfigMutationRejectedError)
		return Object.freeze({
			ok: false as const,
			code: 'mutation_rejected' as const,
			state: 'unchanged' as const,
			message: error.message,
		})
	if (error instanceof HostPolicyRevisionConflictError)
		return Object.freeze({
			ok: false as const,
			code: 'policy_revision_conflict' as const,
			state: 'unchanged' as const,
			message: error.message,
			managedRevision: error.managedRevision,
		})
	if (error instanceof HostPolicyReadOnlyError)
		return Object.freeze({
			ok: false as const,
			code: error.code,
			state: 'unchanged' as const,
			message: error.message,
		})
	if (
		error instanceof HostPolicyMutationRejectedError &&
		(error.code === 'policy_shadowed' ||
			error.code === 'definition_unavailable' ||
			error.code === 'not_forkable' ||
			error.code === 'consumer_unavailable' ||
			error.code === 'provider_unavailable' ||
			error.code === 'requirement_not_found' ||
			error.code === 'provider_incompatible')
	) {
		return Object.freeze({
			ok: false as const,
			code: error.code,
			state: 'unchanged' as const,
			message: error.issue.message,
		})
	}
	if (error instanceof PluginGraphRejectedError) {
		return Object.freeze({
			ok: false as const,
			code: 'graph_rejected' as const,
			state: 'unchanged' as const,
			message: error.message,
		})
	}
	if (error instanceof HostPolicyPersistenceError) {
		return Object.freeze({
			ok: false as const,
			code: 'persistence_failed' as const,
			state: error.state,
			message: error.message,
		})
	}
	throw error
}

function removeFailure(
	error: unknown,
	node: PluginForkNodeAddress,
	state: 'retained' | 'stopped-retained' | 'unknown',
	report?: PluginApplyReport,
): HostForkRemoveResult {
	if (error instanceof DeploymentEditError)
		return Object.freeze({
			ok: false as const,
			code: 'invalid_input' as const,
			state: 'unchanged' as const,
			message: error.message,
		})
	if (error instanceof HostPolicyRevisionConflictError)
		return Object.freeze({
			ok: false as const,
			code: 'policy_revision_conflict' as const,
			state: 'unchanged' as const,
			message: error.message,
			managedRevision: error.managedRevision,
		})
	if (error instanceof HostPolicyReadOnlyError)
		return Object.freeze({
			ok: false as const,
			code: error.code,
			state: 'unchanged' as const,
			message: error.message,
		})
	if (error instanceof HostPolicyMutationRejectedError && error.code === 'policy_shadowed') {
		return Object.freeze({
			ok: false as const,
			code: error.code,
			state: 'unchanged' as const,
			message: error.message,
		})
	}
	if (error instanceof ConfigMutationRejectedError)
		return Object.freeze({
			ok: false as const,
			code: 'mutation_rejected' as const,
			state: 'unchanged' as const,
			message: error.message,
		})
	if (error instanceof HostPolicyMutationRejectedError && error.issue.code === 'fork_referenced') {
		return Object.freeze({
			ok: false as const,
			code: 'fork_referenced' as const,
			state: 'unchanged' as const,
			references: error.issue.references,
			message: error.issue.message,
		})
	}
	if (error instanceof PluginGraphRejectedError) {
		return Object.freeze({
			ok: false as const,
			code: 'graph_rejected' as const,
			state: 'unchanged' as const,
			message: error.message,
		})
	}
	if (error instanceof HostPolicyPersistenceError) {
		return Object.freeze({
			ok: false as const,
			code: 'persistence_failed' as const,
			state: 'unknown' as const,
			node,
			...(report ? { report } : {}),
			message: error.message,
		})
	}
	if (error instanceof ForkMetadataPersistenceError) {
		return Object.freeze({
			ok: false as const,
			code: 'persistence_failed' as const,
			state,
			node,
			...(report ? { report } : {}),
			message: error.message,
		})
	}
	throw error
}

function hasDrainIssues(report: PluginApplyReport | undefined): boolean {
	if (!report) return false
	if (report.core.status !== 'committed') return false
	return report.core.summary.lifecycleReport.issues.some((issue) => issue.phase === 'drain')
}

function combineRemovalReports(
	stopReport: PluginApplyReport | undefined,
	finalReport: PluginApplyReport,
): PluginApplyReport {
	if (!stopReport || finalReport.core.status === 'committed') return finalReport
	return Object.freeze({
		catalogRevision: finalReport.catalogRevision,
		policyRevision: finalReport.policyRevision,
		reconciliation: finalReport.reconciliation,
		persistence: finalReport.persistence,
		writtenFields: finalReport.writtenFields,
		core: stopReport.core,
	})
}
