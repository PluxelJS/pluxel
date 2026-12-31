import {
	parsePluginNodeAddress,
	pluginDefinitionIndexKey,
	pluginNodeAddressEqual,
	type Context,
	type PluginDefinitionAddress,
	type PluginNodeAddress,
} from '@pluxel/core'
import {
	PluginGraphRejectedError,
	HostPolicyReadOnlyError,
	HostPolicyPersistenceError,
	HostPolicyRevisionConflictError,
	HostPolicyMutationRejectedError,
	requirePluginHostCoordinator,
	hostGraphPolicyPatch,
	indexHostGraphPolicy,
	listForkIds,
	nodePolicyKey,
	type HostPluginGraphCommittedState,
	type HostOperationOptions,
	projectPluginApplyReport,
} from '@pluxel/host/internal'
import type {
	PluginConsumerRequirementState,
	PluginDependencyMutationResult,
	PluginProviderOption,
	PluginProviderPolicyInfo,
} from '../../web/protocol'
import { PluginNodeUnavailableError, requireAvailablePluginNode } from './pluginNode'

/** Inspect desired bindings, including unavailable choices, without selecting a new provider. */
export function selectPluginRequirement(
	view: HostPluginGraphCommittedState,
	consumer: PluginNodeAddress,
	requirement: PluginDefinitionAddress,
): Readonly<{
	override: PluginNodeAddress | undefined
	inherited: PluginNodeAddress | undefined
	direct: boolean
}> {
	const policy = indexHostGraphPolicy(view.graphPolicy.snapshot)
	const key = pluginDefinitionIndexKey(requirement)
	const override = policy.dependencyOverrides.get(nodePolicyKey({ consumer, token: requirement }))
	const direct = view.catalog.declarations.has(key)
	const inherited = direct
		? parsePluginNodeAddress({ definition: requirement, variant: 'default' })
		: (policy.providerDefaults.get(key) ?? view.applied.providerDefaults.get(key)?.provider)
	return { override, inherited, direct }
}

/** One catalog walk per inspection. A default policy cannot target a fork. */
function providerOptions(
	view: HostPluginGraphCommittedState,
	requirements: readonly PluginDefinitionAddress[],
	scope: 'consumer' | 'default',
) {
	const options = new Map(
		requirements.map((requirement) => [
			pluginDefinitionIndexKey(requirement),
			[] as PluginProviderOption[],
		]),
	)
	if (options.size === 0) return options
	for (const declaration of view.catalog.declarations.values()) {
		const direct = options.get(pluginDefinitionIndexKey(declaration.address))
		const provided =
			declaration.provides && options.get(pluginDefinitionIndexKey(declaration.provides))
		if (!direct && !provided) continue
		const add = (address: PluginNodeAddress) => {
			const option: PluginProviderOption = {
				address,
				displayName: declaration.displayName,
				availability: 'available',
			}
			direct?.push(option)
			provided?.push(option)
		}
		add({ definition: declaration.address, variant: 'default' })
		if (scope === 'consumer' && declaration.forkable) {
			for (const forkId of listForkIds(view.graphPolicy.snapshot, declaration.address))
				add({ definition: declaration.address, variant: 'fork', forkId })
		}
	}
	return options
}

function projectConsumerRequirements(
	view: HostPluginGraphCommittedState,
	consumer: PluginNodeAddress,
): PluginConsumerRequirementState[] {
	const { requires } = requireAvailablePluginNode(view, consumer).declaration
	if (requires.length === 0) return []
	const options = providerOptions(view, requires, 'consumer')
	return requires.map((requirement) => {
		const key = pluginDefinitionIndexKey(requirement)
		const { override, inherited } = selectPluginRequirement(view, consumer, requirement)
		return {
			requirement,
			kind: view.definitionRoles.get(key)?.role === 'abstract' ? 'abstract' : 'plugin',
			consumerOverride: override ?? null,
			inheritedProvider: inherited ?? null,
			options: options.get(key)!,
		}
	})
}

export async function setPluginConsumerOverride(
	ctx: Context,
	consumer: PluginNodeAddress,
	requirement: PluginDefinitionAddress,
	provider: PluginNodeAddress | null,
	options?: HostOperationOptions,
): Promise<PluginDependencyMutationResult> {
	try {
		const report = await requirePluginHostCoordinator(ctx).updateGraphPolicy(
			hostGraphPolicyPatch({
				type: 'set-dependency-override',
				consumer,
				token: requirement,
				provider,
			}),
			'dependency-override',
			options,
		)
		return { ok: true, status: 'applied', report: projectPluginApplyReport(ctx, report) }
	} catch (error) {
		return dependencyMutationFailure(error)
	}
}

export async function setPluginProviderPolicyDefault(
	ctx: Context,
	policyOwner: PluginNodeAddress,
	provider: PluginNodeAddress | null,
	options?: HostOperationOptions,
): Promise<PluginDependencyMutationResult> {
	try {
		return await requirePluginHostCoordinator(ctx).runExclusive(
			'provider-default',
			async (session): Promise<PluginDependencyMutationResult> => {
				const token = providerPolicyToken(session.state(), policyOwner)
				if (!token)
					return {
						ok: false,
						code: 'provider_policy_unavailable',
						state: 'unchanged',
						error: 'Plugin node does not own an abstract provider policy',
					}
				const report = await session.update({
					graphPolicyPatch: hostGraphPolicyPatch({ type: 'set-provider-default', token, provider }),
					expectedManagedRevision: options?.expectedManagedRevision,
					mode: 'live',
				})
				return { ok: true, status: 'applied', report: projectPluginApplyReport(ctx, report) }
			},
			options,
		)
	} catch (error) {
		if (error instanceof PluginNodeUnavailableError)
			return {
				ok: false,
				code: 'provider_policy_unavailable',
				state: 'unchanged',
				error: error.message,
			}
		return dependencyMutationFailure(error)
	}
}

function providerPolicyToken(view: HostPluginGraphCommittedState, policyOwner: PluginNodeAddress) {
	const declaration = requireAvailablePluginNode(view, policyOwner).declaration
	return policyOwner.variant === 'default' ? declaration.provides : undefined
}

function dependencyMutationFailure(error: unknown): PluginDependencyMutationResult {
	if (
		error instanceof HostPolicyRevisionConflictError ||
		error instanceof HostPolicyReadOnlyError
	) {
		return { ok: false, code: error.code, state: 'unchanged', error: error.message }
	}
	if (error instanceof HostPolicyMutationRejectedError) {
		switch (error.code) {
			case 'policy_shadowed':
			case 'consumer_unavailable':
			case 'provider_unavailable':
			case 'not_forkable':
			case 'requirement_not_found':
			case 'provider_incompatible':
			case 'fork_default_forbidden':
			case 'provider_default_requires_abstract':
				return {
					ok: false,
					code: error.code,
					state: 'unchanged',
					error: error.issue.message,
				}
			default:
				throw error
		}
	}
	if (error instanceof PluginGraphRejectedError) {
		return {
			ok: false,
			code: 'graph_rejected',
			state: 'unchanged',
			error: error.message,
		}
	}
	if (error instanceof HostPolicyPersistenceError) {
		return {
			ok: false,
			code: 'persistence_failed',
			state: error.state,
			error: error.message,
		}
	}
	throw error
}

function projectProviderPolicy(
	view: HostPluginGraphCommittedState,
	policyOwner: PluginNodeAddress,
): PluginProviderPolicyInfo | null {
	const token = providerPolicyToken(view, policyOwner)
	if (!token) return null
	const key = pluginDefinitionIndexKey(token)
	const defaultProvider =
		indexHostGraphPolicy(view.graphPolicy.snapshot).providerDefaults.get(key) ?? null
	return {
		token,
		defaultProvider,
		policyOwnerIsDefault: !!defaultProvider && pluginNodeAddressEqual(defaultProvider, policyOwner),
		options: providerOptions(view, [token], 'default').get(key)!,
	}
}

export function inspectPluginConsumerRequirements(
	ctx: Context,
	consumer: PluginNodeAddress,
	options?: HostOperationOptions,
): Promise<PluginConsumerRequirementState[]> {
	return requirePluginHostCoordinator(ctx).readCommitted(
		(view) => projectConsumerRequirements(view, consumer),
		options,
	)
}

export function inspectPluginProviderPolicy(
	ctx: Context,
	policyOwner: PluginNodeAddress,
	options?: HostOperationOptions,
): Promise<PluginProviderPolicyInfo | null> {
	return requirePluginHostCoordinator(ctx).readCommitted(
		(view) => projectProviderPolicy(view, policyOwner),
		options,
	)
}
