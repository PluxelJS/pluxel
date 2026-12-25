import type { Context, PluginContext } from '../../context/Context'
import { createErr, createOk, type Result } from '../../internal/plain-result'
import {
	DraftGraph,
	type ProviderDecl,
	GraphBuildError,
	type GraphDelta,
	type GraphSnapshot,
	Runtime,
} from '../../internal/di'
import {
	BasePlugin,
	constructPluginGeneration,
	drainPluginGeneration,
	type PluginRequirementResolver,
} from '../composition/BasePlugin'
import { createCallerGenerationView } from '../composition/caller-view'
import { pinContextValue } from '../composition/context-projection'
import type { PluginConstructor } from '../types'
import type { ConcretePluginDefinitionCandidate, PluginConfigDefinition } from './definition'
import {
	formatPluginDefinitionReference,
	formatPluginNodeReference,
	isPluginNodeSlot,
	parsePluginDefinitionAddress,
	parsePluginNodeAddress,
	pluginDefinitionAddressEqual,
	pluginDefinitionIndexKey,
	type PluginDefinitionAddress,
	type PluginDefinitionSlot,
	type PluginNodeAddress,
	type PluginNodeSlot,
	PluginSlotRegistry,
} from './identity'
import type { PluginPartDefinitionTree } from './part-definition'

export type ConcretePluginDefinitionRecord = Readonly<{
	address: PluginDefinitionAddress
	slot: PluginDefinitionSlot
	implementation: PluginConstructor
	revision: number
	displayName: string
	category?: string
	startTimeoutMs?: number
	constructorRequires: readonly PluginDefinitionSlot[]
	requires: readonly PluginDefinitionSlot[]
	dependencyRequests: readonly Readonly<{
		definition: PluginDefinitionSlot
		mode: 'required' | 'optional'
		partPath: readonly string[]
	}>[]
	provides?: PluginDefinitionSlot
	config?: PluginConfigDefinition
	parts: PluginPartDefinitionTree
	forkable: boolean
}>

export type PluginNodeRecord = Readonly<{
	address: PluginNodeAddress
	slot: PluginNodeSlot
	definition: ConcretePluginDefinitionRecord
}>

/** Immutable generation-scoped Context projection. */
export type PluginNodeInfo = Readonly<{
	nodeAddress: PluginNodeAddress
	nodeSlot: PluginNodeSlot
	definitionAddress: PluginDefinitionAddress
	definitionRevision: number
	displayName: string
}>

/** @internal Core-only generation facts; never attached to the public Context shape. */
export type PluginGenerationInfo = Readonly<{
	definitionSlot: PluginDefinitionSlot
	implementation: PluginConstructor
	startTimeoutMs?: number
	config?: PluginConfigDefinition
}>

const generationInfoByContext = new WeakMap<Context, PluginGenerationInfo>()

/** Whether this is the root owner of a Plugin generation, including during init. */
export function isPluginGenerationContext(ctx: Context): ctx is PluginContext {
	return generationInfoByContext.has(ctx)
}

/** @internal Read Core-only facts for one generation Context. */
export function requirePluginGenerationInfo(ctx: Context): PluginGenerationInfo {
	const info = generationInfoByContext.get(ctx)
	if (!info) throw new Error('[pluxel/core] Context is not a Plugin generation')
	return info
}

export type PluginGraph = GraphSnapshot<PluginNodeRecord>
export type PluginRuntime = Runtime<PluginNodeRecord>
export type CreatePluginContext = () => Context

type DependencyBinding = Readonly<{
	consumer: PluginNodeSlot
	requirement: PluginDefinitionSlot
	provider: PluginNodeSlot
}>

type DefinitionFamilyDelta = {
	readonly added: Set<PluginNodeSlot>
	readonly removed: Set<PluginNodeSlot>
}

export type PluginGraphDelta = GraphDelta<PluginNodeSlot>

export type PreparedDefinitionBuild = {
	runtime: PluginRuntime
	delta: PluginGraphDelta
	confirm: () => void
}

export class PluginGenerationConstructionError extends Error {
	override readonly name = 'PluginGenerationConstructionError'
	readonly code = 'plugin_generation_construction_failed'
	readonly cleanup: Promise<void>

	constructor(cause: unknown, cleanup: Promise<void>) {
		const detail = cause instanceof Error ? cause.message : String(cause)
		super(`Plugin generation construction failed: ${detail}`, { cause })
		this.cleanup = cleanup
	}
}

/** Clone each definition's membership once per draft. Committed sets are never edited in place. */
class DefinitionMembers<T> {
	private readonly committed = new Map<PluginDefinitionSlot, ReadonlySet<T>>()
	private readonly pending = new Map<PluginDefinitionSlot, Set<T>>()

	get(definition: PluginDefinitionSlot): ReadonlySet<T> | undefined {
		return this.pending.get(definition) ?? this.committed.get(definition)
	}

	add(definition: PluginDefinitionSlot, member: T): void {
		this.edit(definition).add(member)
	}

	delete(definition: PluginDefinitionSlot, member: T): void {
		this.edit(definition).delete(member)
	}

	private edit(definition: PluginDefinitionSlot): Set<T> {
		let members = this.pending.get(definition)
		if (!members) {
			members = new Set(this.committed.get(definition))
			this.pending.set(definition, members)
		}
		return members
	}

	commit(): void {
		for (const [definition, members] of this.pending) {
			if (members.size === 0) this.committed.delete(definition)
			else this.committed.set(definition, members)
		}
		this.pending.clear()
	}

	reset(): void {
		this.pending.clear()
	}
}

export class PluginDefinitions {
	private readonly draft = new DraftGraph<PluginNodeRecord>()
	private committedRuntime = new Runtime(this.draft.graph)
	readonly slots: PluginSlotRegistry = new PluginSlotRegistry()

	private readonly definitions = new Map<PluginDefinitionSlot, ConcretePluginDefinitionRecord>()
	private readonly nodes = new Map<PluginNodeSlot, PluginNodeRecord>()
	private readonly nodesByDefinition = new Map<PluginDefinitionSlot, Set<PluginNodeSlot>>()
	private readonly providerDefaults = new Map<PluginDefinitionSlot, PluginNodeSlot>()
	private readonly bindingsByConsumer = new Map<
		PluginNodeSlot,
		ReadonlyMap<PluginDefinitionSlot, DependencyBinding>
	>()
	private readonly inboundBindings = new DefinitionMembers<DependencyBinding>()
	private readonly providersByAbstract = new DefinitionMembers<PluginDefinitionSlot>()

	private readonly pendingDefinitions = new Map<
		PluginDefinitionSlot,
		ConcretePluginDefinitionRecord | null
	>()
	private readonly pendingNodes = new Map<PluginNodeSlot, PluginNodeRecord | null>()
	private readonly pendingNodeFamilyDeltas = new Map<PluginDefinitionSlot, DefinitionFamilyDelta>()
	private readonly pendingProviderDefaults = new Map<PluginDefinitionSlot, PluginNodeSlot | null>()
	private readonly pendingBindingsByConsumer = new Map<
		PluginNodeSlot,
		ReadonlyMap<PluginDefinitionSlot, DependencyBinding> | null
	>()
	private readonly candidateByRecord = new WeakMap<
		ConcretePluginDefinitionRecord,
		ConcretePluginDefinitionCandidate
	>()
	private readonly nextRevision = new WeakMap<PluginDefinitionSlot, number>()
	private readonly factories = new WeakMap<
		PluginNodeRecord,
		ProviderDecl<PluginNodeRecord>['create']
	>()
	private readonly dirtyDefinitions = new Set<PluginDefinitionSlot>()
	private readonly dirtyConsumers = new Set<PluginNodeSlot>()
	private readonly dirtyProviderTokens = new Set<PluginDefinitionSlot>()

	constructor(private readonly createPluginContext: CreatePluginContext) {}

	get lastGraph(): PluginGraph {
		return this.draft.graph
	}

	hasPendingChanges(): boolean {
		return this.draft.hasPendingChanges()
	}

	get runtime(): PluginRuntime {
		return this.committedRuntime
	}

	internDefinition(address: PluginDefinitionAddress): PluginDefinitionSlot {
		return this.slots.internDefinition(address)
	}

	internNode(address: PluginNodeAddress): PluginNodeSlot {
		return this.slots.internNode(address)
	}

	lookupDefinition(address: PluginDefinitionAddress): PluginDefinitionSlot | undefined {
		return this.slots.lookupDefinition(address)
	}

	resolvePlanningNode(address: PluginNodeAddress): PluginNodeSlot | undefined {
		const slot = this.slots.lookupNode(address)
		if (!slot) return undefined
		return this.nodeRecord(slot) ? slot : undefined
	}

	resolveCommittedNode(address: PluginNodeAddress): PluginNodeSlot | undefined {
		const slot = this.slots.lookupNode(address)
		if (!slot) return undefined
		return this.nodes.has(slot) ? slot : undefined
	}

	committedNodeAddresses(): readonly PluginNodeAddress[] {
		return Array.from(this.nodes.keys(), (slot) => this.slots.nodeAddress(slot))
	}

	committedProviderDefaultAddresses(): readonly PluginDefinitionAddress[] {
		return Array.from(this.providerDefaults.keys(), (slot) => this.slots.definitionAddress(slot))
	}

	committedNodeRecord(slot: PluginNodeSlot): PluginNodeRecord | undefined {
		this.slots.nodeAddress(slot)
		return this.nodes.get(slot)
	}

	collectPlanningCascadeTargets(node: PluginNodeSlot): Set<PluginNodeSlot> {
		return this.draft.collectCascadeTargets(node) as Set<PluginNodeSlot>
	}

	materializeNode(
		inputAddress: PluginNodeAddress,
		candidate: ConcretePluginDefinitionCandidate,
	): PluginNodeSlot {
		const parsedAddress = parsePluginNodeAddress(inputAddress)
		this.assertCandidateAddress(candidate, parsedAddress.definition)
		if (parsedAddress.variant === 'fork' && !candidate.declaration.forkable) {
			throw new TypeError('[pluxel/core] Plugin definition does not allow fork nodes')
		}
		const node = this.slots.internNode(parsedAddress)
		const definition = node.definition
		const address = this.slots.nodeAddress(node)
		let record = this.definitionRecord(definition)
		if (record) {
			if (this.candidateByRecord.get(record) !== candidate) {
				throw new Error(
					'[pluxel/core] A materialized definition can only change through replaceDefinition()',
				)
			}
		} else {
			record = this.createDefinitionRecord(definition, candidate)
			this.setDefinitionRecord(definition, record)
		}
		const current = this.nodeRecord(node)
		if (current) {
			if (current.definition !== record) {
				throw new Error('[pluxel/core] Conflicting Plugin node materialization')
			}
			return node
		}

		const nodeRecord = Object.freeze({ address, slot: node, definition: record })
		this.setNodeRecord(node, nodeRecord)
		this.addDefinitionNode(definition, node)
		this.dirtyDefinitions.add(definition)
		this.dirtyConsumers.add(node)
		this.draft.put(this.createProviderDeclaration(nodeRecord))
		return node
	}

	dematerializeNode(node: PluginNodeSlot): void {
		const current = this.nodeRecord(node)
		if (!current) return

		this.deleteOutgoingBindings(node)
		// A sibling fork can keep the definition alive after its selected default disappears.
		const token = current.definition.provides
		if (token && this.providerDefault(token) === node) this.dirtyProviderTokens.add(token)
		this.setNodeRecord(node, undefined)
		const definition = current.definition.slot
		this.removeDefinitionNode(definition, node)
		if (this.definitionNodeCount(definition) === 0) {
			this.setDefinitionRecord(definition, undefined)
		}
		this.dirtyDefinitions.add(definition)
		this.dirtyConsumers.add(node)
		this.draft.remove(node)
	}

	replaceDefinition(
		inputAddress: PluginDefinitionAddress,
		candidate: ConcretePluginDefinitionCandidate,
	): void {
		const address = parsePluginDefinitionAddress(inputAddress)
		this.assertCandidateAddress(candidate, address)
		const definition = this.slots.lookupDefinition(address)
		if (!definition || !this.definitionRecord(definition)) return
		const family = [...this.definitionNodes(definition)]
		const next = this.createDefinitionRecord(definition, candidate)
		this.setDefinitionRecord(definition, next)
		for (const node of family) {
			const nodeRecord = Object.freeze({
				address: this.slots.nodeAddress(node),
				slot: node,
				definition: next,
			})
			this.setNodeRecord(node, nodeRecord)
			this.dirtyConsumers.add(node)
			this.draft.put(this.createProviderDeclaration(nodeRecord))
		}
		this.dirtyDefinitions.add(definition)
	}

	restartNode(inputAddress: PluginNodeAddress): PluginNodeSlot {
		const node = this.slots.lookupNode(inputAddress)
		if (!node || !this.nodeRecord(node))
			throw new Error('[pluxel/core] Cannot restart an absent Plugin node')
		return node
	}

	setProviderDefault(
		inputToken: PluginDefinitionAddress,
		inputProvider: PluginNodeAddress | null,
	): void {
		const token = this.slots.lookupDefinition(inputToken)
		if (!token) {
			if (inputProvider === null) return
			throw new Error('[pluxel/core] Provider default token is absent')
		}
		const previous = this.providerDefault(token)
		const provider = inputProvider === null ? undefined : this.slots.lookupNode(inputProvider)
		if (inputProvider !== null && !provider) {
			throw new Error('[pluxel/core] Provider default target is absent')
		}
		if (previous === provider) return
		this.pendingProviderDefaults.set(token, provider ?? null)
		this.dirtyProviderTokens.add(token)
		for (const node of [previous, provider]) {
			if (!node) continue
			const record = this.nodeRecord(node)
			if (record) this.draft.put(this.createProviderDeclaration(record))
		}
	}

	setDependencyOverride(
		inputConsumer: PluginNodeAddress,
		inputRequirement: PluginDefinitionAddress,
		inputProvider: PluginNodeAddress | null,
	): void {
		const consumer = this.slots.lookupNode(inputConsumer)
		if (!consumer || !this.nodeRecord(consumer)) {
			throw new Error('[pluxel/core] Dependency override consumer is absent')
		}
		const requirement = this.slots.lookupDefinition(inputRequirement)
		if (!requirement) {
			throw new Error('[pluxel/core] Dependency override requirement is absent')
		}
		const current = new Map(this.consumerBindings(consumer))
		const previous = current.get(requirement)
		if (inputProvider === null) {
			if (!previous) return
			current.delete(requirement)
			this.inboundBindings.delete(previous.provider.definition, previous)
		} else {
			const provider = this.slots.lookupNode(inputProvider)
			if (!provider || !this.nodeRecord(provider)) {
				throw new Error('[pluxel/core] Dependency override provider is absent')
			}
			if (previous?.provider === provider) return
			if (previous) this.inboundBindings.delete(previous.provider.definition, previous)
			const binding = Object.freeze({ consumer, requirement, provider })
			current.set(requirement, binding)
			this.inboundBindings.add(provider.definition, binding)
		}
		this.pendingBindingsByConsumer.set(consumer, current.size === 0 ? null : current)
		this.dirtyConsumers.add(consumer)
		const node = this.nodeRecord(consumer)
		if (node) this.draft.put(this.createProviderDeclaration(node))
	}

	resetDraft(): void {
		this.draft.reset()
		this.inboundBindings.reset()
		this.providersByAbstract.reset()
		this.clearPendingState()
	}

	build(): Result<PreparedDefinitionBuild, GraphBuildError> {
		const structural = this.validateStructuralState()
		if (structural) return createErr(structural)
		const built = this.draft.build()
		if (built.ok === false) return createErr(this.enrichGraphBuildError(built.err))
		assertPluginGraphDelta(built.val.delta)
		const graph = built.val.graph
		// Editing a default or an override rewrites DI declarations without replacing the
		// underlying node record. Only changed implementations invalidate their own instance.
		const replaced = built.val.delta.replaced.filter(
			(node) => this.lastGraph.declaration(node)?.meta !== graph.declaration(node)?.meta,
		)
		const runtime = this.committedRuntime.forGraph(graph)
		let confirmed = false
		const ret: PreparedDefinitionBuild = {
			runtime,
			delta: { ...built.val.delta, replaced },
			confirm: () => {
				if (confirmed) return
				confirmed = true
				runtime.deleteMany(built.val.delta.removed)
				runtime.deleteMany(replaced)
				built.val.commit()
				this.confirmPendingState()
				this.committedRuntime = runtime
			},
		}
		return createOk(ret)
	}

	private createDefinitionRecord(
		slot: PluginDefinitionSlot,
		candidate: ConcretePluginDefinitionCandidate,
	): ConcretePluginDefinitionRecord {
		const declaration = candidate.declaration
		const revision = (this.nextRevision.get(slot) ?? 0) + 1
		this.nextRevision.set(slot, revision)
		const record: ConcretePluginDefinitionRecord = Object.freeze({
			address: this.slots.definitionAddress(slot),
			slot,
			implementation: candidate.implementation,
			revision,
			displayName: declaration.displayName,
			...(declaration.category === undefined ? {} : { category: declaration.category }),
			...(declaration.startTimeoutMs === undefined
				? {}
				: { startTimeoutMs: declaration.startTimeoutMs }),
			constructorRequires: Object.freeze(
				declaration.constructorRequires.map((address) => this.slots.internDefinition(address)),
			),
			requires: Object.freeze(
				declaration.requires.map((address) => this.slots.internDefinition(address)),
			),
			dependencyRequests: Object.freeze(
				declaration.dependencyRequests.map((request) =>
					Object.freeze({
						definition: this.slots.internDefinition(request.definition),
						mode: request.mode,
						partPath: request.partPath,
					}),
				),
			),
			...(declaration.provides === undefined
				? {}
				: { provides: this.slots.internDefinition(declaration.provides) }),
			...(declaration.config === undefined ? {} : { config: declaration.config }),
			parts: declaration.parts,
			forkable: declaration.forkable,
		})
		this.candidateByRecord.set(record, candidate)
		return record
	}

	private createProviderDeclaration(node: PluginNodeRecord): ProviderDecl<PluginNodeRecord> {
		const record = node.definition
		const bindings = this.consumerBindings(node.slot)
		const deps = record.requires.map(
			(requirement) => bindings.get(requirement)?.provider ?? requirement,
		)
		// optional() observes only the concrete default. Only a required dependency on that
		// same definition still targeting its default supersedes the optional edge.
		const requiredTargetsDefault = (definition: PluginDefinitionSlot): boolean => {
			if (!record.requires.includes(definition)) return false
			const override = bindings.get(definition)?.provider
			return !override || override === this.slots.defaultNode(definition)
		}
		const optionalDeps = new Set<PluginNodeSlot>()
		for (const request of record.dependencyRequests) {
			if (request.mode !== 'optional' || requiredTargetsDefault(request.definition)) continue
			optionalDeps.add(this.slots.defaultNode(request.definition))
		}
		const tokens: PluginDefinitionSlot[] = []
		if (node.slot.variant === 'default') {
			tokens.push(record.slot)
			if (record.provides && this.providerDefault(record.provides) === node.slot) {
				tokens.push(record.provides)
			}
		}
		let create = this.factories.get(node)
		if (!create) {
			create = (...resolvedDependencies) => this.instantiateNode(node, resolvedDependencies)
			this.factories.set(node, create)
		}
		return {
			key: node.slot,
			tokens,
			deps,
			optionalDeps: [...optionalDeps],
			meta: node,
			create,
		}
	}

	private instantiateNode(
		node: PluginNodeRecord,
		resolvedDependencies: readonly unknown[],
	): BasePlugin {
		const pluginContext = this.createPluginContext()
		const partContexts = new Set<Context>()
		installPluginGenerationInfo(pluginContext, node)
		try {
			if (resolvedDependencies.length !== node.definition.requires.length) {
				throw new Error('[pluxel/core] Resolved Plugin requirements do not match graph facts')
			}
			const resolvedByRequirement = new Map<string, BasePlugin>()
			for (let index = 0; index < node.definition.requires.length; index++) {
				const requirement = node.definition.requires[index]!
				resolvedByRequirement.set(
					pluginDefinitionIndexKey(this.slots.definitionAddress(requirement)),
					resolvedDependencies[index] as BasePlugin,
				)
			}
			const resolveRequirement: PluginRequirementResolver = (requirement, consumer) => {
				const provider = resolvedByRequirement.get(pluginDefinitionIndexKey(requirement))
				if (!provider) {
					throw new Error(
						`[pluxel/core] Requirement ${requirement.exportName} was not aggregated onto the owning Plugin graph`,
					)
				}
				return createCallerGenerationView(provider, consumer)
			}
			return constructPluginGeneration(
				node.definition.implementation,
				pluginContext,
				node.definition.parts,
				node.definition.constructorRequires.map((requirement) =>
					this.slots.definitionAddress(requirement),
				),
				resolveRequirement,
				resolvedByRequirement,
				partContexts,
			)
		} catch (cause) {
			const cleanup = drainPluginGeneration(pluginContext, partContexts)
			throw new PluginGenerationConstructionError(cause, cleanup)
		}
	}

	private validateStructuralState(): GraphBuildError | undefined {
		for (const definition of this.dirtyDefinitions) {
			for (const binding of this.inboundBindings.get(definition) ?? []) {
				const issue = this.validateBinding(binding)
				if (issue) return issue
			}
			const record = this.definitionRecord(definition)
			if (!record) continue
			if (this.providersByAbstract.get(definition)?.size) {
				return invalidDeclaration(
					this.definitionNodes(definition).values().next().value ?? definition,
					'A Plugin definition address cannot be both concrete and abstract',
				)
			}
			if (record.provides && this.definitionRecord(record.provides)) {
				return invalidDeclaration(
					this.definitionNodes(definition).values().next().value ?? definition,
					'A concrete Plugin definition cannot also be used as an abstract provider token',
				)
			}
			for (const node of this.definitionNodes(definition)) {
				if (node.variant === 'fork' && !record.forkable) {
					return invalidDeclaration(node, 'Plugin definition does not allow fork nodes')
				}
			}
		}
		for (const token of this.dirtyProviderTokens) {
			const provider = this.providerDefault(token)
			if (!provider) continue
			const record = this.nodeRecord(provider)
			if (!record) return invalidDeclaration(provider, 'Provider default target is absent')
			if (provider.variant !== 'default') {
				return invalidDeclaration(provider, 'A fork node cannot be a provider default')
			}
			if (record.definition.provides !== token) {
				return invalidDeclaration(provider, 'Provider default is incompatible with its token')
			}
			if (this.definitionRecord(token)) {
				return invalidDeclaration(provider, 'Provider default token must be abstract')
			}
		}
		for (const consumer of this.dirtyConsumers) {
			for (const binding of this.consumerBindings(consumer).values()) {
				const issue = this.validateBinding(binding)
				if (issue) return issue
			}
		}
		return undefined
	}

	private enrichGraphBuildError(error: GraphBuildError): GraphBuildError {
		const diagnostics: Array<{
			kind: 'invalid_declaration'
			nodeKey: PluginNodeSlot
			message: string
		}> = []
		for (const issue of error.issues) {
			if (issue.kind !== 'circular_dependency') continue
			for (let index = 0; index + 1 < issue.chain.length; index++) {
				const consumer = issue.chain[index]
				const provider = issue.chain[index + 1]
				if (!isPluginNodeSlot(consumer) || !isPluginNodeSlot(provider)) continue
				const record = this.nodeRecord(consumer)
				const providerRecord = this.nodeRecord(provider)
				if (!record || !providerRecord) continue
				const requests = record.definition.dependencyRequests.filter((request) =>
					request.mode === 'optional'
						? this.slots.defaultNode(request.definition) === provider
						: this.requestTargetsProvider(consumer, request.definition, provider),
				)
				if (requests.length === 0) continue
				const sources = requests.map((request) => {
					const location = request.mode === 'required' ? 'constructor' : 'init.optional()'
					const source =
						request.partPath.length === 0
							? `owner ${location}`
							: `Part ${request.partPath.join('.')} ${location}`
					const effective =
						record.definition.requires.includes(request.definition) &&
						this.requestTargetsProvider(consumer, request.definition, provider)
							? 'required'
							: 'optional'
					const requirement = formatPluginDefinitionReference(
						this.slots.definitionAddress(request.definition),
					)
					return `${source} (${request.mode}${request.mode === effective ? '' : `; effective ${effective}`}) via ${requirement}`
				})
				diagnostics.push({
					kind: 'invalid_declaration',
					nodeKey: consumer,
					message: `Plugin dependency cycle edge to ${formatPluginNodeReference(providerRecord.address)} was requested by ${sources.join(', ')}`,
				})
			}
		}
		return diagnostics.length === 0 ? error : new GraphBuildError([...error.issues, ...diagnostics])
	}

	private requestTargetsProvider(
		consumer: PluginNodeSlot,
		requirement: PluginDefinitionSlot,
		provider: PluginNodeSlot,
	): boolean {
		const binding = this.consumerBindings(consumer).get(requirement)
		if (binding) return binding.provider === provider
		if (provider.variant !== 'default') return false
		const providerRecord = this.nodeRecord(provider)
		if (!providerRecord) return false
		if (providerRecord.definition.slot === requirement) return true
		return (
			providerRecord.definition.provides === requirement &&
			this.providerDefault(requirement) === provider
		)
	}

	private validateBinding(binding: DependencyBinding): GraphBuildError | undefined {
		const consumer = this.nodeRecord(binding.consumer)
		if (!consumer) {
			return invalidDeclaration(binding.consumer, 'Dependency override consumer is absent')
		}
		if (!consumer.definition.requires.includes(binding.requirement)) {
			return invalidDeclaration(
				binding.consumer,
				'Dependency override requirement is not declared by its consumer',
			)
		}
		const provider = this.nodeRecord(binding.provider)
		if (!provider) {
			return invalidDeclaration(binding.consumer, 'Dependency override provider is absent')
		}
		if (
			provider.definition.slot !== binding.requirement &&
			provider.definition.provides !== binding.requirement
		) {
			return invalidDeclaration(binding.consumer, 'Dependency override provider is incompatible')
		}
		return undefined
	}

	private assertCandidateAddress(
		candidate: ConcretePluginDefinitionCandidate,
		address: PluginDefinitionAddress,
	): void {
		if (
			!candidate ||
			typeof candidate !== 'object' ||
			typeof candidate.implementation !== 'function' ||
			!candidate.declaration ||
			!pluginDefinitionAddressEqual(candidate.declaration.address, address)
		) {
			throw new TypeError('[pluxel/core] Candidate definition address does not match operation')
		}
	}

	private definitionRecord(
		definition: PluginDefinitionSlot,
	): ConcretePluginDefinitionRecord | undefined {
		if (this.pendingDefinitions.has(definition)) {
			return this.pendingDefinitions.get(definition) ?? undefined
		}
		return this.definitions.get(definition)
	}

	private nodeRecord(node: PluginNodeSlot): PluginNodeRecord | undefined {
		if (this.pendingNodes.has(node)) return this.pendingNodes.get(node) ?? undefined
		return this.nodes.get(node)
	}

	private definitionNodes(definition: PluginDefinitionSlot): ReadonlySet<PluginNodeSlot> {
		const committed = this.nodesByDefinition.get(definition) ?? EMPTY_NODE_SET
		const delta = this.pendingNodeFamilyDeltas.get(definition)
		if (!delta) return committed
		const merged = new Set(committed)
		for (const node of delta.removed) merged.delete(node)
		for (const node of delta.added) merged.add(node)
		return merged
	}

	private providerDefault(token: PluginDefinitionSlot): PluginNodeSlot | undefined {
		if (this.pendingProviderDefaults.has(token)) {
			return this.pendingProviderDefaults.get(token) ?? undefined
		}
		return this.providerDefaults.get(token)
	}

	private consumerBindings(
		consumer: PluginNodeSlot,
	): ReadonlyMap<PluginDefinitionSlot, DependencyBinding> {
		if (this.pendingBindingsByConsumer.has(consumer)) {
			return this.pendingBindingsByConsumer.get(consumer) ?? EMPTY_BINDINGS
		}
		return this.bindingsByConsumer.get(consumer) ?? EMPTY_BINDINGS
	}

	private setDefinitionRecord(
		definition: PluginDefinitionSlot,
		record: ConcretePluginDefinitionRecord | undefined,
	): void {
		const previous = this.definitionRecord(definition)
		if (previous?.provides !== record?.provides) {
			if (previous?.provides) this.providersByAbstract.delete(previous.provides, definition)
			if (record?.provides) this.providersByAbstract.add(record.provides, definition)
			if (previous?.provides) this.dirtyProviderTokens.add(previous.provides)
			if (record?.provides) this.dirtyProviderTokens.add(record.provides)
		}
		this.pendingDefinitions.set(definition, record ?? null)
		this.dirtyDefinitions.add(definition)
	}

	private setNodeRecord(node: PluginNodeSlot, record: PluginNodeRecord | undefined): void {
		this.pendingNodes.set(node, record ?? null)
	}

	private definitionFamilyDelta(definition: PluginDefinitionSlot): DefinitionFamilyDelta {
		let delta = this.pendingNodeFamilyDeltas.get(definition)
		if (!delta) {
			delta = { added: new Set(), removed: new Set() }
			this.pendingNodeFamilyDeltas.set(definition, delta)
		}
		return delta
	}

	private addDefinitionNode(definition: PluginDefinitionSlot, node: PluginNodeSlot): void {
		const delta = this.definitionFamilyDelta(definition)
		if (!delta.removed.delete(node)) delta.added.add(node)
	}

	private removeDefinitionNode(definition: PluginDefinitionSlot, node: PluginNodeSlot): void {
		const delta = this.definitionFamilyDelta(definition)
		if (!delta.added.delete(node)) delta.removed.add(node)
	}

	private definitionNodeCount(definition: PluginDefinitionSlot): number {
		const committed = this.nodesByDefinition.get(definition)?.size ?? 0
		const delta = this.pendingNodeFamilyDeltas.get(definition)
		return delta ? committed + delta.added.size - delta.removed.size : committed
	}

	private deleteOutgoingBindings(consumer: PluginNodeSlot): void {
		const bindings = this.consumerBindings(consumer)
		if (bindings.size === 0) return
		for (const binding of bindings.values()) {
			this.inboundBindings.delete(binding.provider.definition, binding)
		}
		this.pendingBindingsByConsumer.set(consumer, null)
	}

	private confirmPendingState(): void {
		applyOverlay(this.definitions, this.pendingDefinitions)
		applyOverlay(this.nodes, this.pendingNodes)
		for (const [definition, delta] of this.pendingNodeFamilyDeltas) {
			const family = this.nodesByDefinition.get(definition) ?? new Set<PluginNodeSlot>()
			for (const node of delta.removed) family.delete(node)
			for (const node of delta.added) family.add(node)
			if (family.size === 0) this.nodesByDefinition.delete(definition)
			else this.nodesByDefinition.set(definition, family)
		}
		applyOverlay(this.providerDefaults, this.pendingProviderDefaults)
		applyOverlay(this.bindingsByConsumer, this.pendingBindingsByConsumer)
		this.inboundBindings.commit()
		this.providersByAbstract.commit()
		this.clearPendingState()
	}

	private clearPendingState(): void {
		this.pendingDefinitions.clear()
		this.pendingNodes.clear()
		this.pendingNodeFamilyDeltas.clear()
		this.pendingProviderDefaults.clear()
		this.pendingBindingsByConsumer.clear()
		this.dirtyDefinitions.clear()
		this.dirtyConsumers.clear()
		this.dirtyProviderTokens.clear()
	}
}

const EMPTY_NODE_SET: ReadonlySet<PluginNodeSlot> = new Set()
const EMPTY_BINDINGS: ReadonlyMap<PluginDefinitionSlot, DependencyBinding> = new Map()

function installPluginGenerationInfo(
	ctx: Context,
	node: PluginNodeRecord,
): asserts ctx is PluginContext {
	const definition = node.definition
	pinContextValue(
		ctx,
		'pluginInfo',
		Object.freeze({
			nodeAddress: node.address,
			nodeSlot: node.slot,
			definitionAddress: definition.address,
			definitionRevision: definition.revision,
			displayName: definition.displayName,
		}),
	)
	generationInfoByContext.set(
		ctx,
		Object.freeze({
			definitionSlot: definition.slot,
			implementation: definition.implementation,
			...(definition.startTimeoutMs === undefined
				? {}
				: { startTimeoutMs: definition.startTimeoutMs }),
			...(definition.config === undefined ? {} : { config: definition.config }),
		}),
	)
	Object.preventExtensions(ctx)
}

function invalidDeclaration(nodeKey: object, message: string): GraphBuildError {
	return new GraphBuildError([{ kind: 'invalid_declaration', nodeKey, message }])
}

function applyOverlay<K, V>(target: Map<K, V>, overlay: ReadonlyMap<K, V | null>): void {
	for (const [key, value] of overlay) {
		if (value === null) target.delete(key)
		else target.set(key, value)
	}
}

function assertPluginGraphDelta(delta: GraphDelta): asserts delta is PluginGraphDelta {
	for (const key of delta.added) assertNode(key)
	for (const key of delta.removed) assertNode(key)
	for (const key of delta.affected) assertNode(key)
	for (const key of delta.replaced) assertNode(key)
}

function assertNode(value: unknown): asserts value is PluginNodeSlot {
	if (!isPluginNodeSlot(value)) {
		throw new TypeError('[pluxel/core] Plugin graph produced a non-slot key')
	}
}
