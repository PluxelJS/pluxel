import {
	formatPluginDefinitionReference,
	formatPluginNodeReference,
	parsePluginNodeAddress,
	pluginDefinitionAddressEqual,
	pluginDefinitionIndexKey,
	pluginNodeAddressEqual,
	pluginNodeIndexKey,
	type PluginDefinitionAddress,
	type PluginNodeAddress,
} from '@pluxel/core'
import type { ConcretePluginDefinitionCandidate } from '@pluxel/core/internal'
import type { HostDependencyOverride, HostGraphPolicySnapshot, HostProviderDefault } from './policy'
import type { PluginCatalogSnapshot } from './catalog'
import { nodePolicyKey } from './policy-input'
import { indexHostGraphPolicy } from './state-helpers'

export type PluginReconciliationIssue =
	| Readonly<{
			kind: 'consumer_unavailable'
			consumer: PluginNodeAddress
			message: string
	  }>
	| Readonly<{
			kind: 'requirement_removed'
			binding: 'dependency-override'
			consumer: PluginNodeAddress
			requirement: PluginDefinitionAddress
			provider: PluginNodeAddress
			message: string
	  }>
	| Readonly<{
			kind: 'provider_unavailable' | 'provider_incompatible'
			binding: 'provider-default' | 'dependency-override'
			consumer?: PluginNodeAddress
			requirement: PluginDefinitionAddress
			provider: PluginNodeAddress
			message: string
	  }>
	| Readonly<{
			kind: 'fork_not_allowed'
			node: PluginNodeAddress
			message: string
	  }>
	| Readonly<{
			kind: 'fork_default_forbidden'
			requirement: PluginDefinitionAddress
			provider: PluginNodeAddress
			message: string
	  }>
	| Readonly<{
			kind: 'provider_default_requires_abstract'
			requirement: PluginDefinitionAddress
			provider: PluginNodeAddress
			message: string
	  }>
	| Readonly<{
			kind: 'explicit_binding_invalid'
			binding: 'provider-default' | 'dependency-override'
			consumer?: PluginNodeAddress
			requirement: PluginDefinitionAddress
			provider: PluginNodeAddress
			message: string
	  }>
	| Readonly<{
			kind: 'missing_required_provider'
			consumer: PluginNodeAddress
			requirement: PluginDefinitionAddress
			message: string
	  }>

export type CorePluginOperation =
	| Readonly<{
			type: 'materialize-node'
			address: PluginNodeAddress
			candidate: ConcretePluginDefinitionCandidate
	  }>
	| Readonly<{
			type: 'dematerialize-node'
			address: PluginNodeAddress
	  }>
	| Readonly<{
			type: 'restart-node'
			address: PluginNodeAddress
	  }>
	| Readonly<{
			type: 'replace-definition'
			address: PluginDefinitionAddress
			candidate: ConcretePluginDefinitionCandidate
	  }>
	| Readonly<{
			type: 'set-provider-default'
			token: PluginDefinitionAddress
			provider: PluginNodeAddress | null
	  }>
	| Readonly<{
			type: 'set-dependency-override'
			consumer: PluginNodeAddress
			requirement: PluginDefinitionAddress
			provider: PluginNodeAddress | null
	  }>

type AppliedNode = Readonly<{
	address: PluginNodeAddress
	candidate: ConcretePluginDefinitionCandidate
}>

export type PluginSessionIntent = 'inherit' | 'run' | 'stop'
export type PluginActivationReason = 'auto-start' | 'session' | 'dependency'

export type HostPluginSessionEntry = Readonly<{
	address: PluginNodeAddress
	intent: Exclude<PluginSessionIntent, 'inherit'>
}>

export type HostPluginDesiredControl = Readonly<{
	address: PluginNodeAddress
	activationReason: PluginActivationReason
}>

export type AppliedPluginGraphSnapshot = Readonly<{
	nodes: ReadonlyMap<string, AppliedNode>
	providerDefaults: ReadonlyMap<string, Readonly<HostProviderDefault>>
	dependencyOverrides: ReadonlyMap<string, Readonly<HostDependencyOverride>>
}>

export type ReconciliationPlan = Readonly<{
	catalogRevision: number
	policyRevision: number
	coreOperations: readonly CorePluginOperation[]
	blocked: readonly PluginReconciliationIssue[]
	desiredControl: ReadonlyMap<string, HostPluginDesiredControl>
	applied: AppliedPluginGraphSnapshot
}>

export function emptyAppliedPluginGraphSnapshot(): AppliedPluginGraphSnapshot {
	return Object.freeze({
		nodes: new Map(),
		providerDefaults: new Map(),
		dependencyOverrides: new Map(),
	})
}

export function reconcilePluginGraph(input: {
	catalog: PluginCatalogSnapshot
	graphPolicy: HostGraphPolicySnapshot
	policyRevision: number
	sessionIntents?: ReadonlyMap<string, HostPluginSessionEntry>
	applied?: AppliedPluginGraphSnapshot
}): ReconciliationPlan {
	const applied = input.applied ?? emptyAppliedPluginGraphSnapshot()
	const selection = selectPluginGraph({
		declarations: input.catalog.declarations,
		graphPolicy: input.graphPolicy,
		sessionIntents: input.sessionIntents,
	})
	const nodes = new Map<string, AppliedNode>()
	for (const [key, { address }] of selection.nodes) {
		const candidate = input.catalog.byDefinition.get(
			pluginDefinitionIndexKey(address.definition),
		)!.candidate
		nodes.set(key, Object.freeze({ address, candidate }))
	}
	const nextApplied: AppliedPluginGraphSnapshot = Object.freeze({
		nodes,
		providerDefaults: selection.providerDefaults,
		dependencyOverrides: selection.dependencyOverrides,
	})
	return Object.freeze({
		catalogRevision: input.catalog.revision,
		policyRevision: input.policyRevision,
		coreOperations: Object.freeze(diffAppliedGraph(applied, nextApplied)),
		blocked: selection.blocked,
		desiredControl: selection.desiredControl,
		applied: nextApplied,
	})
}

export type PolicyDeclaration = Pick<
	ConcretePluginDefinitionCandidate['declaration'],
	'address' | 'requires' | 'optional' | 'provides'
> &
	Readonly<{ forkable?: boolean; attachments?: readonly PluginDefinitionAddress[] }>
type Declarations = ReadonlyMap<string, PolicyDeclaration>
const canonicalDefaultNodes = new WeakMap<PluginDefinitionAddress, PluginNodeAddress>()

/** Return the canonical frozen default node address for a definition, preserving WeakMap key caching. */
export function canonicalDefaultNode(definition: PluginDefinitionAddress): PluginNodeAddress {
	let node = canonicalDefaultNodes.get(definition)
	if (!node) {
		node = parsePluginNodeAddress({ definition, variant: 'default' })
		canonicalDefaultNodes.set(definition, node)
	}
	return node
}

/** Evaluate desired policy on declarations before attaching any executable implementation. */
export function selectPluginGraph(input: {
	declarations: Declarations
	graphPolicy: HostGraphPolicySnapshot
	sessionIntents?: ReadonlyMap<string, HostPluginSessionEntry>
}): Readonly<{
	nodes: Map<string, CandidateNode>
	providerDefaults: Map<string, HostProviderDefault>
	dependencyOverrides: Map<string, ResolvedOverride>
	blocked: readonly PluginReconciliationIssue[]
	desiredControl: Map<string, HostPluginDesiredControl>
}> {
	const issues: PluginReconciliationIssue[] = []
	const issueKeys = new Set<string>()
	const blocked = new Set<string>()
	const sessionIntents = input.sessionIntents ?? new Map<string, HostPluginSessionEntry>()
	const explicitStops = new Set(
		[...sessionIntents].filter(([, entry]) => entry.intent === 'stop').map(([key]) => key),
	)
	const desired = new Map<string, PluginNodeAddress>()
	const activationReasons = new Map<string, PluginActivationReason>()
	for (const address of input.graphPolicy.autoStart) {
		const key = pluginNodeIndexKey(address)
		if (explicitStops.has(key)) continue
		desired.set(key, address)
		activationReasons.set(key, 'auto-start')
	}
	for (const [key, entry] of sessionIntents) {
		if (entry.intent !== 'run') continue
		desired.set(key, entry.address)
		activationReasons.set(key, 'session')
	}
	const candidates = candidateNodes(
		input.declarations,
		input.graphPolicy,
		issues,
		issueKeys,
		blocked,
	)

	for (const [key, address] of desired) {
		if (candidates.has(key)) continue
		addIssue(issues, issueKeys, {
			kind: 'consumer_unavailable',
			consumer: address,
			message: `Plugin node is desired but unavailable: ${formatPluginNodeReference(address)}`,
		})
		blocked.add(key)
	}

	const providerDefaults = resolveProviderDefaults({
		catalog: input.declarations,
		state: input.graphPolicy,
		issues,
		issueKeys,
	})

	const validOverrides = new Map<string, ResolvedOverride>()
	// Dependency expansion can pull in a consumer after admission. An invalid explicit
	// selection must block that consumer even if it was not an initial startup root.
	const unavailableOverrides = new Map<string, PluginNodeAddress[]>()
	for (const override of input.graphPolicy.dependencyOverrides) {
		const consumerKey = pluginNodeIndexKey(override.consumer)
		const consumer = candidates.get(consumerKey)
		if (!consumer) {
			addIssue(issues, issueKeys, {
				kind: 'consumer_unavailable',
				consumer: override.consumer,
				message: `Dependency override consumer is unavailable: ${formatPluginNodeReference(override.consumer)}`,
			})
			blocked.add(consumerKey)
			continue
		}
		if (!hasRequirement(consumer.declaration, override.requirement)) {
			addIssue(issues, issueKeys, {
				kind: 'requirement_removed',
				binding: 'dependency-override',
				consumer: override.consumer,
				requirement: override.requirement,
				provider: override.provider,
				message: `Dependency requirement no longer exists: ${formatPluginDefinitionReference(override.requirement)}`,
			})
			blocked.add(consumerKey)
			continue
		}
		const providerIssue = validateProvider({
			catalog: input.declarations,
			state: input.graphPolicy,
			binding: 'dependency-override',
			consumer: override.consumer,
			requirement: override.requirement,
			provider: override.provider,
		})
		const resolvedOverride = {
			consumer: override.consumer,
			requirement: override.requirement,
			provider: override.provider,
		}
		if (providerIssue) {
			addIssue(issues, issueKeys, providerIssue)
			blocked.add(consumerKey)
			if (providerIssue.kind === 'provider_unavailable') {
				const missing = unavailableOverrides.get(consumerKey) ?? []
				missing.push(override.provider)
				unavailableOverrides.set(consumerKey, missing)
			}
			continue
		}
		validOverrides.set(nodePolicyKey(override), resolvedOverride)
	}

	const rootDesiredKeys = new Set(desired.keys())
	const resolvedProvidersByConsumer = expandRequiredProviders({
		catalog: input.declarations,
		candidates,
		desired,
		activationReasons,
		explicitStops,
		blocked,
		providerDefaults: providerDefaults.effective,
		invalidProviderDefaults: providerDefaults.invalid,
		validOverrides,
		unavailableOverrides,
		issues,
		issueKeys,
	})

	// Materialize only providers reachable from unblocked root-desired nodes so blocked
	// consumers cannot leave orphaned dependency-only providers running.
	const activeNodes = new Set<string>()
	const activeQueue: string[] = []
	for (const key of rootDesiredKeys) {
		if (blocked.has(key) || !candidates.has(key)) continue
		activeNodes.add(key)
		activeQueue.push(key)
	}
	for (let cursor = 0; cursor < activeQueue.length; cursor++) {
		const consumerKey = activeQueue[cursor]!
		for (const providerKey of resolvedProvidersByConsumer.get(consumerKey) ?? []) {
			if (activeNodes.has(providerKey) || blocked.has(providerKey) || !candidates.has(providerKey))
				continue
			activeNodes.add(providerKey)
			activeQueue.push(providerKey)
		}
	}

	const desiredNodes = new Map<string, CandidateNode>()
	for (const [key, node] of candidates) {
		if (!activeNodes.has(key)) continue
		desiredNodes.set(key, node)
	}

	const desiredProviderDefaults = new Map<string, HostProviderDefault>()
	for (const [key, value] of providerDefaults.effective) {
		if (!desiredNodes.has(pluginNodeIndexKey(value.provider))) continue
		desiredProviderDefaults.set(key, value)
	}

	const desiredOverrides = new Map<string, ResolvedOverride>()
	for (const [key, value] of validOverrides) {
		if (
			desiredNodes.has(pluginNodeIndexKey(value.consumer)) &&
			desiredNodes.has(pluginNodeIndexKey(value.provider))
		) {
			desiredOverrides.set(key, value)
		}
	}

	const desiredControl = new Map<string, HostPluginDesiredControl>()
	for (const [key, address] of desired) {
		const activationReason = activationReasons.get(key)
		if (!activationReason) continue
		if (
			!rootDesiredKeys.has(key) &&
			!activeNodes.has(key) &&
			!blocked.has(key) &&
			candidates.has(key)
		) {
			continue
		}
		desiredControl.set(key, Object.freeze({ address, activationReason }))
	}
	return Object.freeze({
		nodes: desiredNodes,
		providerDefaults: desiredProviderDefaults,
		dependencyOverrides: desiredOverrides,
		blocked: Object.freeze(sortIssues(issues)),
		desiredControl,
	})
}

/**
 * Selects desired-policy issues that make a live catalog transition unsafe.
 * Cold boot keeps the same issues as blocked projection; a live process keeps its
 * last-known-good catalog instead of invalidating explicit state or half-replacing a definition.
 */
export function catalogTransitionRejections(input: {
	previous: PluginCatalogSnapshot
	next: PluginCatalogSnapshot
	plan: ReconciliationPlan
}): readonly PluginReconciliationIssue[] {
	const changed = new Set<string>()
	const removedProvides = new Set<string>()
	for (const entry of input.next.entries) {
		const previous = input.previous.byDefinition.get(entry.indexKey)
		if (!previous || previous.candidate !== entry.candidate) {
			changed.add(entry.indexKey)
			const previousProvides = previous?.candidate.declaration.provides
			const nextProvides = entry.candidate.declaration.provides
			if (
				previousProvides &&
				(!nextProvides || !pluginDefinitionAddressEqual(previousProvides, nextProvides))
			) {
				removedProvides.add(pluginDefinitionIndexKey(previousProvides))
			}
		}
	}
	return livePolicyRejections(changed, input.plan.blocked, removedProvides)
}

/** Policy failures that retain the committed catalog when the given definitions change live. */
export function livePolicyRejections(
	changed: ReadonlySet<string>,
	issues: readonly PluginReconciliationIssue[],
	removedProvides?: ReadonlySet<string>,
): readonly PluginReconciliationIssue[] {
	return Object.freeze(
		issues.filter((issue) => {
			switch (issue.kind) {
				case 'consumer_unavailable':
				case 'requirement_removed':
					return changed.has(pluginDefinitionIndexKey(issue.consumer.definition))
				case 'missing_required_provider':
					return (
						changed.has(pluginDefinitionIndexKey(issue.consumer.definition)) ||
						Boolean(removedProvides?.has(pluginDefinitionIndexKey(issue.requirement)))
					)
				case 'fork_not_allowed':
					return changed.has(pluginDefinitionIndexKey(issue.node.definition))
				default:
					return (
						changed.has(pluginDefinitionIndexKey(issue.provider.definition)) ||
						('consumer' in issue &&
							issue.consumer !== undefined &&
							changed.has(pluginDefinitionIndexKey(issue.consumer.definition)))
					)
			}
		}),
	)
}

type CandidateNode = Readonly<{
	address: PluginNodeAddress
	declaration: PolicyDeclaration
}>

type ResolvedOverride = Readonly<HostDependencyOverride>

type RequiredProviderEdge = Readonly<{
	consumerKey: string
	consumer: PluginNodeAddress
	requirement: PluginDefinitionAddress
}>

function expandRequiredProviders(input: {
	catalog: Declarations
	candidates: ReadonlyMap<string, CandidateNode>
	desired: Map<string, PluginNodeAddress>
	activationReasons: Map<string, PluginActivationReason>
	explicitStops: ReadonlySet<string>
	blocked: Set<string>
	providerDefaults: ReadonlyMap<string, Readonly<HostProviderDefault>>
	invalidProviderDefaults: ReadonlyMap<string, PluginReconciliationIssue>
	validOverrides: ReadonlyMap<string, ResolvedOverride>
	unavailableOverrides: ReadonlyMap<string, readonly PluginNodeAddress[]>
	issues: PluginReconciliationIssue[]
	issueKeys: Set<string>
}): Map<string, string[]> {
	const dependentsByProvider = new Map<string, RequiredProviderEdge[]>()
	const resolvedProvidersByConsumer = new Map<string, string[]>()
	const desiredQueue = [...input.desired.keys()]

	for (let cursor = 0; cursor < desiredQueue.length; cursor++) {
		const consumerKey = desiredQueue[cursor]!
		if (input.blocked.has(consumerKey)) {
			for (const provider of input.unavailableOverrides.get(consumerKey) ?? []) {
				addDependencyDesired(input, desiredQueue, provider)
			}
			continue
		}
		const node = input.candidates.get(consumerKey)
		if (!node) continue
		for (const requirement of node.declaration.requires) {
			const explicit = input.validOverrides.get(
				nodePolicyKey({ consumer: node.address, requirement }),
			)?.provider
			const requirementKey = pluginDefinitionIndexKey(requirement)
			if (!explicit && !input.catalog.get(requirementKey)) {
				const invalidDefault = input.invalidProviderDefaults.get(requirementKey)
				if (invalidDefault) {
					if (invalidDefault.kind === 'provider_unavailable') {
						addDependencyDesired(input, desiredQueue, invalidDefault.provider)
					}
					blockMissingProvider(input, consumerKey, node.address, requirement)
					continue
				}
			}
			const selected =
				explicit ?? resolveImplicitProvider(requirement, input.catalog, input.providerDefaults)
			const providerKey = selected ? pluginNodeIndexKey(selected) : undefined
			if (!selected || !providerKey || input.explicitStops.has(providerKey)) {
				blockMissingProvider(input, consumerKey, node.address, requirement)
				continue
			}
			addDependencyDesired(input, desiredQueue, selected)
			if (!input.candidates.has(providerKey)) {
				blockMissingProvider(input, consumerKey, node.address, requirement)
				continue
			}
			const providers = resolvedProvidersByConsumer.get(consumerKey)
			if (providers) providers.push(providerKey)
			else resolvedProvidersByConsumer.set(consumerKey, [providerKey])
			const dependents = dependentsByProvider.get(providerKey) ?? []
			dependents.push({ consumerKey, consumer: node.address, requirement })
			dependentsByProvider.set(providerKey, dependents)
		}
	}

	const blockedQueue = [...input.blocked]
	for (let cursor = 0; cursor < blockedQueue.length; cursor++) {
		const providerKey = blockedQueue[cursor]!
		for (const edge of dependentsByProvider.get(providerKey) ?? []) {
			if (input.blocked.has(edge.consumerKey)) continue
			blockMissingProvider(input, edge.consumerKey, edge.consumer, edge.requirement)
			blockedQueue.push(edge.consumerKey)
		}
	}
	return resolvedProvidersByConsumer
}

function addDependencyDesired(
	input: {
		desired: Map<string, PluginNodeAddress>
		activationReasons: Map<string, PluginActivationReason>
	},
	desiredQueue: string[],
	provider: PluginNodeAddress,
): void {
	const providerKey = pluginNodeIndexKey(provider)
	if (input.desired.has(providerKey)) return
	input.desired.set(providerKey, provider)
	input.activationReasons.set(providerKey, 'dependency')
	desiredQueue.push(providerKey)
}

function blockMissingProvider(
	input: {
		blocked: Set<string>
		issues: PluginReconciliationIssue[]
		issueKeys: Set<string>
	},
	consumerKey: string,
	consumer: PluginNodeAddress,
	requirement: PluginDefinitionAddress,
): void {
	input.blocked.add(consumerKey)
	addIssue(input.issues, input.issueKeys, {
		kind: 'missing_required_provider',
		consumer,
		requirement,
		message: `Missing required Plugin provider ${formatPluginDefinitionReference(requirement)} for ${formatPluginNodeReference(consumer)}`,
	})
}

function candidateNodes(
	catalog: Declarations,
	state: HostGraphPolicySnapshot,
	issues: PluginReconciliationIssue[],
	issueKeys: Set<string>,
	blocked: Set<string>,
): Map<string, CandidateNode> {
	const nodes = new Map<string, CandidateNode>()
	for (const declaration of catalog.values()) {
		const address = canonicalDefaultNode(declaration.address)
		nodes.set(pluginNodeIndexKey(address), Object.freeze({ address, declaration }))
	}
	for (const address of state.forks) {
		const declaration = catalog.get(pluginDefinitionIndexKey(address.definition))
		const key = pluginNodeIndexKey(address)
		if (!declaration) continue
		if (!declaration.forkable) {
			addIssue(issues, issueKeys, {
				kind: 'fork_not_allowed',
				node: address,
				message: `Plugin definition is not forkable: ${formatPluginNodeReference(address)}`,
			})
			blocked.add(key)
			continue
		}
		nodes.set(key, Object.freeze({ address, declaration }))
	}
	return nodes
}

function resolveProviderDefaults(input: {
	catalog: Declarations
	state: HostGraphPolicySnapshot
	issues: PluginReconciliationIssue[]
	issueKeys: Set<string>
}): {
	effective: Map<string, HostProviderDefault>
	invalid: Map<string, PluginReconciliationIssue>
} {
	const effective = new Map<string, HostProviderDefault>()
	const invalid = new Map<string, PluginReconciliationIssue>()
	const explicit = new Set<string>()
	for (const binding of input.state.providerDefaults) {
		const key = pluginDefinitionIndexKey(binding.token)
		explicit.add(key)
		const issue = validateProvider({
			catalog: input.catalog,
			state: input.state,
			binding: 'provider-default',
			requirement: binding.token,
			provider: binding.provider,
		})
		if (issue) {
			addIssue(input.issues, input.issueKeys, issue)
			invalid.set(key, issue)
		} else effective.set(key, { token: binding.token, provider: binding.provider })
	}

	// Keep the same deterministic first provider without collecting and sorting each family.
	for (const declaration of input.catalog.values()) {
		const token = declaration.provides
		if (!token) continue
		const key = pluginDefinitionIndexKey(token)
		if (explicit.has(key)) continue
		const provider = canonicalDefaultNode(declaration.address)
		const previous = effective.get(key)
		if (!previous || pluginNodeIndexKey(provider) < pluginNodeIndexKey(previous.provider)) {
			effective.set(key, { token, provider })
		}
	}
	return { effective, invalid }
}

function validateProvider(input: {
	catalog: Declarations
	state: HostGraphPolicySnapshot
	binding: 'provider-default' | 'dependency-override'
	consumer?: PluginNodeAddress
	requirement: PluginDefinitionAddress
	provider: PluginNodeAddress
}): PluginReconciliationIssue | undefined {
	if (input.binding === 'provider-default' && input.provider.variant === 'fork') {
		return {
			kind: 'fork_default_forbidden',
			requirement: input.requirement,
			provider: input.provider,
			message: 'A fork cannot be selected as a global provider default',
		}
	}
	const declaration = input.catalog.get(pluginDefinitionIndexKey(input.provider.definition))
	if (
		!declaration ||
		(input.provider.variant === 'fork' &&
			!indexHostGraphPolicy(input.state).forkNodeKeys.has(pluginNodeIndexKey(input.provider)))
	) {
		return bindingIssue(
			'provider_unavailable',
			input,
			'Provider is not available in the route catalog',
		)
	}
	if (input.provider.variant === 'fork' && !declaration.forkable) {
		return bindingIssue('explicit_binding_invalid', input, 'Explicit provider fork is not allowed')
	}
	if (
		input.binding === 'provider-default' &&
		(!declaration.provides ||
			!pluginDefinitionAddressEqual(declaration.provides, input.requirement))
	) {
		return {
			kind: 'provider_default_requires_abstract',
			requirement: input.requirement,
			provider: input.provider,
			message: 'Global provider default must publish the requested abstract token',
		}
	}
	if (!providerCompatible(declaration, input.requirement)) {
		return bindingIssue(
			'provider_incompatible',
			input,
			'Provider does not implement the required Plugin definition',
		)
	}
	return undefined
}

function bindingIssue(
	kind: 'provider_unavailable' | 'provider_incompatible' | 'explicit_binding_invalid',
	input: {
		binding: 'provider-default' | 'dependency-override'
		consumer?: PluginNodeAddress
		requirement: PluginDefinitionAddress
		provider: PluginNodeAddress
	},
	message: string,
): PluginReconciliationIssue {
	return {
		kind,
		binding: input.binding,
		...(input.consumer ? { consumer: input.consumer } : {}),
		requirement: input.requirement,
		provider: input.provider,
		message,
	} as PluginReconciliationIssue
}

function providerCompatible(
	declaration: PolicyDeclaration,
	requirement: PluginDefinitionAddress,
): boolean {
	return (
		pluginDefinitionAddressEqual(declaration.address, requirement) ||
		(!!declaration.provides && pluginDefinitionAddressEqual(declaration.provides, requirement))
	)
}

function hasRequirement(
	declaration: PolicyDeclaration,
	requirement: PluginDefinitionAddress,
): boolean {
	return declaration.requires.some((address) => pluginDefinitionAddressEqual(address, requirement))
}

function resolveImplicitProvider(
	requirement: PluginDefinitionAddress,
	catalog: Declarations,
	providerDefaults: ReadonlyMap<string, Readonly<HostProviderDefault>>,
): PluginNodeAddress | undefined {
	const concrete = catalog.get(pluginDefinitionIndexKey(requirement))
	if (concrete) return canonicalDefaultNode(concrete.address)
	return providerDefaults.get(pluginDefinitionIndexKey(requirement))?.provider
}

/** Required bindings for materializable nodes, using the same override and implicit selection as reconciliation. */
export function selectedRequiredBindings(
	catalog: Declarations,
	graph: Pick<AppliedPluginGraphSnapshot, 'dependencyOverrides' | 'providerDefaults'> & {
		nodes: ReadonlyMap<string, { address: PluginNodeAddress }>
	},
): Map<string, ResolvedOverride> {
	const bindings = new Map<string, ResolvedOverride>()
	for (const { address: consumer } of graph.nodes.values()) {
		const declaration = catalog.get(pluginDefinitionIndexKey(consumer.definition))!
		for (const requirement of declaration.requires) {
			const key = nodePolicyKey({ consumer, requirement })
			const provider =
				graph.dependencyOverrides.get(key)?.provider ??
				resolveImplicitProvider(requirement, catalog, graph.providerDefaults)
			if (provider) bindings.set(key, { consumer, requirement, provider })
		}
	}
	return bindings
}

function diffAppliedGraph(
	current: AppliedPluginGraphSnapshot,
	next: AppliedPluginGraphSnapshot,
): CorePluginOperation[] {
	const operations: CorePluginOperation[] = []
	const currentByDefinition = nodesByDefinition(current.nodes)
	const nextByDefinition = nodesByDefinition(next.nodes)
	for (const [definitionKey, node] of nextByDefinition) {
		const previous = currentByDefinition.get(definitionKey)
		if (!previous || previous.candidate === node.candidate) continue
		operations.push({
			type: 'replace-definition',
			address: node.address.definition,
			candidate: node.candidate,
		})
	}
	for (const [key, node] of next.nodes) {
		if (current.nodes.has(key)) continue
		operations.push({ type: 'materialize-node', address: node.address, candidate: node.candidate })
	}

	for (const [key, binding] of current.dependencyOverrides) {
		// A setter replaces the previous binding, and removing a consumer drops its own overrides.
		if (
			next.dependencyOverrides.has(key) ||
			!next.nodes.has(pluginNodeIndexKey(binding.consumer))
		) {
			continue
		}
		operations.push({
			type: 'set-dependency-override',
			consumer: binding.consumer,
			requirement: binding.requirement,
			provider: null,
		})
	}
	for (const [key, binding] of next.dependencyOverrides) {
		const previous = current.dependencyOverrides.get(key)
		if (previous && pluginNodeAddressEqual(previous.provider, binding.provider)) continue
		operations.push({ type: 'set-dependency-override', ...binding })
	}

	for (const [key, binding] of current.providerDefaults) {
		if (next.providerDefaults.has(key)) continue
		operations.push({ type: 'set-provider-default', token: binding.token, provider: null })
	}
	for (const [key, binding] of next.providerDefaults) {
		const previous = current.providerDefaults.get(key)
		if (previous && pluginNodeAddressEqual(previous.provider, binding.provider)) continue
		operations.push({ type: 'set-provider-default', ...binding })
	}

	for (const [key, node] of current.nodes) {
		if (next.nodes.has(key)) continue
		operations.push({ type: 'dematerialize-node', address: node.address })
	}
	return operations
}

function nodesByDefinition(nodes: ReadonlyMap<string, AppliedNode>): Map<string, AppliedNode> {
	const out = new Map<string, AppliedNode>()
	for (const node of nodes.values()) {
		const key = pluginDefinitionIndexKey(node.address.definition)
		if (!out.has(key)) out.set(key, node)
	}
	return out
}

function addIssue(
	issues: PluginReconciliationIssue[],
	keys: Set<string>,
	issue: PluginReconciliationIssue,
): void {
	const key = pluginReconciliationIssueKey(issue)
	if (keys.has(key)) return
	keys.add(key)
	issues.push(Object.freeze(issue))
}

/** Stable semantic identity for one reconciliation issue across status projections. */
export function pluginReconciliationIssueKey(issue: PluginReconciliationIssue): string {
	const consumer =
		'consumer' in issue && issue.consumer !== undefined ? pluginNodeIndexKey(issue.consumer) : ''
	const requirement = 'requirement' in issue ? pluginDefinitionIndexKey(issue.requirement) : ''
	const provider = 'provider' in issue ? pluginNodeIndexKey(issue.provider) : ''
	const node = 'node' in issue ? pluginNodeIndexKey(issue.node) : ''
	return `${issue.kind}:${consumer}:${requirement}:${provider}:${node}`
}

function sortIssues(issues: PluginReconciliationIssue[]): PluginReconciliationIssue[] {
	return issues.sort((left, right) => {
		const leftKey = pluginReconciliationIssueKey(left)
		const rightKey = pluginReconciliationIssueKey(right)
		return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0
	})
}
