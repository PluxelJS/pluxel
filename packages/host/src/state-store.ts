import type { PluginConfigRecordSnapshot } from '@pluxel/core/services'
import { pluginNodeIndexKey, type Context, type PluginNodeAddress } from '@pluxel/core'
import { DEFAULT_PLUGIN_EXECUTION } from '@pluxel/core/internal'
import { DeploymentFile } from './deployment-document'
import type { PluginCatalogSnapshot } from './catalog'
import { applyHostPolicyMutation, HostPolicyMutationRejectedError } from './mutation'
import { freezeTrustedHostGraphPolicy, type HostGraphPolicyPatch } from './state'
import { hostGraphPolicyEqual, hostPolicyInputEqual } from './policy-equality'
import {
	HostGraphPolicyRevisionConflictError,
	HOST_GRAPH_POLICY_FIELDS,
	HOST_GLOBAL_POLICY_FIELDS,
	HOST_EXECUTION_POLICY_FIELDS,
	type HostDependencyOverrideChoice,
	type HostGraphPolicySnapshot,
	type HostGraphPolicyVersion,
	type HostPolicyInput,
	type HostPolicyValues,
	type HostPolicyField,
	type HostGlobalPolicyField,
	type HostNodePolicyMode,
	type HostNodePolicyTarget,
	type HostExecutionPolicy,
	type HostExecutionPolicyField,
} from './policy'
import {
	HostPolicyInputError,
	canonicalHostPolicyInput,
	indexChoices,
	nodePolicyKey,
	snapshotHostPolicy,
	sortChoices,
	type ResolvedHostPolicy,
} from './policy-input'
import {
	DeploymentRevisionConflict,
	assertResolvedHostStoreStorage,
	type ResolvedHostStoreStorageOptions,
} from './document-storage'
import { hostInputSource, type HostInputMode, type HostInputSource } from './input-mode'
import type { HostPersistenceRetention, HostPersistenceResult } from './persistence'

export type HostNodePolicySelection = Readonly<{
	target: HostNodePolicyTarget
	mode: HostInputMode
	source: HostInputSource
	shadowed: boolean
}>
export type HostPolicySnapshot = Readonly<{
	readonly: boolean
	managedInput: HostPolicyInput
	effective: HostPolicyValues
	mode: Readonly<Record<HostPolicyField, HostInputMode>>
	sources: Readonly<Record<HostGlobalPolicyField, HostInputSource>>
	shadowedFields: readonly HostGlobalPolicyField[]
	nodeModes: readonly HostNodePolicyMode[]
	selections: readonly HostNodePolicySelection[]
	managedRevision: string
	appliedExecution: HostExecutionPolicy
	pendingExecutionFields: readonly HostExecutionPolicyField[]
	application: 'applied' | 'requires-host-recreation'
}>

export class HostPolicyRevisionConflictError extends Error {
	override readonly name = 'HostPolicyRevisionConflictError'
	readonly code = 'revision_conflict' as const
	constructor(public readonly managedRevision: string) {
		super('[host:policy] Managed input changed; refresh the policy before editing')
	}
}
export class HostPolicyReadOnlyError extends Error {
	override readonly name = 'HostPolicyReadOnlyError'
	readonly code = 'mutation_rejected' as const
	constructor() {
		super('[host:policy] Management writes are disabled by readOnly')
	}
}

export class HostPolicyStore {
	readonly ready: Promise<void>
	readonly declaredNodes: ReadonlyMap<string, PluginNodeAddress>
	readonly definitionCategories: ReadonlyMap<string, string>
	isReady = false
	private managed: HostPolicyInput = Object.freeze({})
	private revision = 0
	private identity?: string
	private readonly nodeModes: ReadonlyMap<string, HostNodePolicyMode>
	private effective!: HostPolicyValues
	private configuration?: HostPolicySnapshot
	private graph!: HostGraphPolicySnapshot
	private versioned!: HostGraphPolicyVersion
	private appliedExecution!: HostExecutionPolicy
	private forkConfigEdit?: {
		owner: PluginNodeAddress
		config: PluginConfigRecordSnapshot['config'] | null
	}
	private disposed = false
	private closing?: Promise<void>
	private activeCommit?: Promise<HostGraphPolicyVersion>
	readonly retention: HostPersistenceRetention

	constructor(
		readonly ctx: Context,
		private readonly options: ResolvedHostPolicy = snapshotHostPolicy(),
		private readonly documents: ResolvedHostStoreStorageOptions = {},
		declaredNodes: readonly PluginNodeAddress[] = [],
		private readonly deployment: DeploymentFile | undefined = documents.storage
			? new DeploymentFile(documents.storage)
			: undefined,
		definitionCategories: ReadonlyMap<string, string> = new Map(),
	) {
		this.nodeModes = indexChoices(options.nodeModes)
		this.declaredNodes = new Map(declaredNodes.map((node) => [pluginNodeIndexKey(node), node]))
		this.definitionCategories = new Map(definitionCategories)
		assertResolvedHostStoreStorage(documents)
		this.retention = documents.retention ?? (documents.storage ? 'unknown' : 'session')
		ctx.effects.defer(() => this.dispose(), { tag: 'HostPolicyStore' })
		const finish = () => {
			this.refresh()
			this.appliedExecution = executionValues(this.effective)
			this.isReady = true
		}
		this.ready = (documents.storage ? this.loadFromDisk() : Promise.resolve()).then(finish)
	}

	snapshot(): HostGraphPolicySnapshot {
		return this.graph
	}
	managedSnapshot(): HostPolicyInput {
		return this.managed
	}
	versionedSnapshot(): HostGraphPolicyVersion {
		return this.versioned
	}
	managedRevision(): string {
		// A Worker may create the root before a request permits access to randomness.
		this.identity ??= crypto.randomUUID()
		return `${this.identity}:policy:${this.revision}`
	}
	executionSnapshot(): HostExecutionPolicy {
		return this.appliedExecution
	}
	assertManagedRevision(expected: string | undefined): void {
		if (expected !== undefined && expected !== this.managedRevision())
			throw new HostPolicyRevisionConflictError(this.managedRevision())
	}

	private policyValues(
		saved: HostPolicyInput,
		selections?: HostNodePolicySelection[],
	): HostPolicyValues {
		return resolveHostPolicyValues(this.options, saved, selections, this.nodeModes)
	}

	effectiveSnapshot(input: HostPolicyInput): HostGraphPolicySnapshot {
		if (input === this.managed) return this.graph
		const graph = graphState(this.policyValues(input))
		assertPolicyGraphReferences(graph)
		return graph
	}

	configurationSnapshot(input: HostPolicyInput = this.managed): HostPolicySnapshot {
		if (input === this.managed && this.configuration) return this.configuration
		const selections: HostNodePolicySelection[] = []
		const effective = this.policyValues(input, selections)
		assertPolicyGraphReferences(effective)
		const sources = Object.freeze(
			Object.fromEntries(
				HOST_GLOBAL_POLICY_FIELDS.map((field) => [
					field,
					hostInputSource(this.options.mode[field], this.options.declared[field], input[field]),
				]),
			),
		) as HostPolicySnapshot['sources']
		const pendingExecutionFields = Object.freeze(
			HOST_EXECUTION_POLICY_FIELDS.filter(
				(field) => effective[field] !== this.appliedExecution[field],
			),
		)
		const configuration: HostPolicySnapshot = Object.freeze({
			readonly: this.documents.readOnly ?? false,
			managedInput: input,
			effective,
			mode: this.options.mode,
			sources,
			shadowedFields: Object.freeze(
				HOST_GLOBAL_POLICY_FIELDS.filter(
					(field) => input[field] !== undefined && sources[field] !== 'saved',
				),
			),
			nodeModes: this.options.nodeModes,
			selections: sortChoices(
				selections,
				({ target }) => `${target.field}:${nodePolicyKey(target)}`,
			),
			managedRevision: this.managedRevision(),
			appliedExecution: this.appliedExecution,
			pendingExecutionFields,
			application: pendingExecutionFields.length > 0 ? 'requires-host-recreation' : 'applied',
		})
		if (input === this.managed) this.configuration = configuration
		return configuration
	}

	/** Apply a command to its raw choice keys and admit the intended effective graph. */
	prepareAction(
		catalog: PluginCatalogSnapshot,
		patch: HostGraphPolicyPatch | undefined,
	): HostPolicyInput {
		if (!patch || patch.operations.length === 0) return this.managed
		const target = applyHostPolicyMutation(catalog, this.graph, patch)
		const input = applyManagedPolicyAction(
			this.managed,
			this.options.declared,
			this.graph,
			target,
			patch,
		)
		const effective = this.policyValues(input)
		const shadowed = HOST_GRAPH_POLICY_FIELDS.find(
			(field) => !hostGraphPolicyEqual(effective, target, field),
		)
		if (shadowed !== undefined)
			throw new HostPolicyMutationRejectedError(
				Object.freeze({
					code: 'policy_shadowed',
					field: shadowed,
					message: `policy.${shadowed} is controlled by a declaration; change the declaration or its mode before this action`,
				}),
			)
		if (!hostPolicyInputEqual(input, this.managed)) this.assertMutable()
		return input
	}
	assertMutable(): void {
		if (!this.isReady) throw new Error('[HostPolicyStore] Policy is not ready')
		if (this.disposed) throw new Error('[HostPolicyStore] Policy is closed')
		if (this.documents.readOnly) throw new HostPolicyReadOnlyError()
	}
	persistence(changed: boolean): HostPersistenceResult {
		return Object.freeze(
			changed ? { status: 'confirmed', retention: this.retention } : { status: 'unchanged' },
		)
	}
	async commitVersioned(
		expectedRevision: number,
		input: HostPolicyInput,
	): Promise<HostGraphPolicyVersion> {
		this.assertMutable()
		if (this.activeCommit) throw new Error('[HostPolicyStore] Nested policy commit is not allowed')
		if (expectedRevision !== this.revision)
			throw new HostGraphPolicyRevisionConflictError(expectedRevision, this.revision)
		const normalized = canonicalHostPolicyInput(input)
		this.effectiveSnapshot(normalized)
		if (hostPolicyInputEqual(this.managed, normalized)) return this.versioned
		const commit = (async () => {
			try {
				await this.deployment?.writePolicy(normalized, this.forkConfigEdit)
			} catch (error) {
				if (error instanceof DeploymentRevisionConflict)
					throw new HostPolicyRevisionConflictError(this.managedRevision())
				throw error
			}
			this.managed = normalized
			this.revision++
			this.refresh()
			return this.versioned
		})()
		this.activeCommit = commit
		try {
			return await commit
		} finally {
			this.activeCommit = undefined
		}
	}
	dispose(): Promise<void> {
		return (this.closing ??= (async () => {
			this.disposed = true
			await this.ready.catch(() => {})
			await this.activeCommit
		})())
	}
	private refresh(): void {
		this.configuration = undefined
		this.effective = this.policyValues(this.managed)
		this.graph = graphState(this.effective)
		assertPolicyGraphReferences(this.graph)
		this.versioned = Object.freeze({ revision: this.revision, snapshot: this.graph })
	}
	private async loadFromDisk(): Promise<void> {
		const document = await this.deployment!.loaded()
		this.managed = document.policy
		if (Object.keys(this.managed).length > 0) this.revision++
	}
	async withInitialForkConfig<T>(
		record: PluginConfigRecordSnapshot,
		run: () => Promise<T>,
	): Promise<T> {
		this.forkConfigEdit = record
		try {
			return await run()
		} finally {
			this.forkConfigEdit = undefined
		}
	}
	async withRemovedForkConfig<T>(owner: PluginNodeAddress, run: () => Promise<T>): Promise<T> {
		this.forkConfigEdit = { owner, config: null }
		try {
			return await run()
		} finally {
			this.forkConfigEdit = undefined
		}
	}

	stageExternalPolicy(
		expectedRevision: number,
		input: HostPolicyInput,
	): () => HostGraphPolicyVersion {
		if (expectedRevision !== this.revision)
			throw new HostGraphPolicyRevisionConflictError(expectedRevision, this.revision)
		const effective = this.policyValues(input)
		const graph = graphState(effective)
		assertPolicyGraphReferences(graph)
		return () => {
			this.configuration = undefined
			this.managed = input
			this.effective = effective
			this.graph = graph
			this.versioned = Object.freeze({ revision: ++this.revision, snapshot: graph })
			return this.versioned
		}
	}
}

export function resolveHostPolicyValues(
	options: ResolvedHostPolicy,
	saved: HostPolicyInput,
	selections?: HostNodePolicySelection[],
	nodeModes: ReadonlyMap<string, HostNodePolicyMode> = indexChoices(options.nodeModes),
): HostPolicyValues {
	const declared = options.declared
	const modeForNode = (target: HostNodePolicyTarget) =>
		nodeModes.get(pluginNodeIndexKey('node' in target ? target.node : target.consumer))?.mode ??
		options.mode[target.field]
	const globalChoice = <K extends HostGlobalPolicyField>(field: K): HostPolicyValues[K] => {
		const source = hostInputSource(options.mode[field], declared[field], saved[field])
		return (
			source === 'declared'
				? declared[field]
				: source === 'saved'
					? saved[field]
					: POLICY_DEFAULTS[field]
		) as HostPolicyValues[K]
	}
	const graph = freezeTrustedHostGraphPolicy({
		autoStart: resolveNodeChoices(
			declared.autoStart,
			saved.autoStart,
			({ node }) => ({ field: 'autoStart', node }),
			selections,
			modeForNode,
		).flatMap(({ node, autoStart }) => (autoStart ? [node] : [])),
		forks: resolveNodeChoices(
			declared.forks,
			saved.forks,
			({ node }) => ({ field: 'forks', node }),
			selections,
			modeForNode,
		).flatMap(({ node, deploy }) => (deploy ? [node] : [])),
		dependencyOverrides: resolveNodeChoices(
			declared.dependencyOverrides,
			saved.dependencyOverrides,
			({ consumer, token }) => ({
				field: 'dependencyOverrides',
				consumer,
				token,
			}),
			selections,
			modeForNode,
		).flatMap(({ consumer, token, provider }) =>
			provider === null ? [] : [{ consumer, token, provider }],
		),
		providerDefaults: globalChoice('providerDefaults'),
	})
	const execution = Object.fromEntries(
		HOST_EXECUTION_POLICY_FIELDS.map((field) => [field, globalChoice(field)]),
	) as HostExecutionPolicy
	return Object.freeze({ ...graph, ...execution })
}

function resolveNodeChoices<T extends Parameters<typeof nodePolicyKey>[0]>(
	declared: readonly T[] | undefined,
	saved: readonly T[] | undefined,
	targetOf: (item: T) => HostNodePolicyTarget,
	selections: HostNodePolicySelection[] | undefined,
	modeForNode: (target: HostNodePolicyTarget) => HostInputMode,
): T[] {
	const declaredByKey = indexChoices(declared)
	const savedByKey = indexChoices(saved)
	const keys = new Set([...declaredByKey.keys(), ...savedByKey.keys()])
	const chosen: T[] = []
	for (const key of keys) {
		const declaredChoice = declaredByKey.get(key)
		const managedChoice = savedByKey.get(key)
		const target = targetOf((declaredChoice ?? managedChoice)!)
		const mode = modeForNode(target)
		const source = hostInputSource(mode, declaredChoice, managedChoice)
		const selection =
			source === 'declared' ? declaredChoice : source === 'saved' ? managedChoice : undefined
		if (selection !== undefined) chosen.push(selection)
		if (selections)
			selections.push(
				Object.freeze({
					target: Object.freeze(target),
					mode,
					source,
					shadowed: managedChoice !== undefined && source !== 'saved',
				}),
			)
	}
	return chosen
}

const POLICY_DEFAULTS = Object.freeze({
	providerDefaults: Object.freeze([]),
	...DEFAULT_PLUGIN_EXECUTION,
}) satisfies Pick<HostPolicyValues, HostGlobalPolicyField>

function graphState({
	autoStart,
	forks,
	providerDefaults,
	dependencyOverrides,
}: HostPolicyValues): HostGraphPolicySnapshot {
	return Object.freeze({ autoStart, forks, providerDefaults, dependencyOverrides })
}

function executionValues(values: HostPolicyValues): HostExecutionPolicy {
	return Object.freeze(
		Object.fromEntries(HOST_EXECUTION_POLICY_FIELDS.map((field) => [field, values[field]])),
	) as HostExecutionPolicy
}

export function assertPolicyGraphReferences(state: HostGraphPolicySnapshot): void {
	const forks = new Set(state.forks.map(pluginNodeIndexKey))
	const assertNode = (node: HostGraphPolicySnapshot['autoStart'][number], field: string) => {
		if (node.variant === 'fork' && !forks.has(pluginNodeIndexKey(node)))
			throw new HostPolicyInputError(
				`[host] policy.${field} references a fork absent from policy.forks`,
			)
	}
	for (const node of state.autoStart) assertNode(node, 'autoStart')
	for (const item of state.providerDefaults) assertNode(item.provider, 'providerDefaults')
	for (const item of state.dependencyOverrides) {
		assertNode(item.consumer, 'dependencyOverrides')
		assertNode(item.provider, 'dependencyOverrides')
	}
}

function applyManagedPolicyAction(
	current: HostPolicyInput,
	declared: HostPolicyInput,
	previous: HostGraphPolicySnapshot,
	target: HostGraphPolicySnapshot,
	patch: HostGraphPolicyPatch,
): HostPolicyInput {
	const autoStart = indexChoices(current.autoStart)
	const forks = indexChoices(current.forks)
	const dependencyOverrides = indexChoices(current.dependencyOverrides)
	const declaredAutoStart = indexChoices(declared.autoStart)
	const declaredForks = indexChoices(declared.forks)
	const clearedConsumers = new Set<string>()
	const assignments = new Map<string, HostDependencyOverrideChoice[]>()
	const deployed = new Set(previous.forks.map(pluginNodeIndexKey))
	const started = new Set(previous.autoStart.map(pluginNodeIndexKey))
	for (const operation of patch.operations) {
		switch (operation.type) {
			case 'set-auto-start': {
				const key = pluginNodeIndexKey(operation.node)
				if (
					started.has(key) === operation.autoStart &&
					(autoStart.has(key) || declaredAutoStart.has(key))
				)
					break
				autoStart.set(key, { node: operation.node, autoStart: operation.autoStart })
				if (operation.autoStart) started.add(key)
				else started.delete(key)
				break
			}
			case 'ensure-fork': {
				const key = pluginNodeIndexKey(operation.node)
				if (!deployed.has(key)) forks.set(key, { node: operation.node, deploy: true })
				deployed.add(key)
				break
			}
			case 'remove-fork': {
				const key = pluginNodeIndexKey(operation.node)
				if (deployed.delete(key)) {
					if (declaredForks.get(key)?.deploy === true)
						forks.set(key, { node: operation.node, deploy: false })
					else forks.delete(key)
				}
				break
			}
			case 'set-dependency-override': {
				const { consumer, token, provider } = operation
				const key = pluginNodeIndexKey(consumer)
				const choices = assignments.get(key) ?? []
				choices.push({ consumer, token, provider })
				assignments.set(key, choices)
				break
			}
			case 'remove-node-policy': {
				const key = pluginNodeIndexKey(operation.node)
				if (operation.node.variant === 'fork' && !deployed.has(key)) break
				started.delete(key)
				autoStart.delete(key)
				if (declaredAutoStart.get(key)?.autoStart === true)
					autoStart.set(key, { node: operation.node, autoStart: false })
				clearedConsumers.add(key)
				assignments.delete(key)
				break
			}
		}
	}
	// Sweep each layer once. A consumer reset needs explicit nulls for declared bindings.
	if (clearedConsumers.size > 0) {
		for (const [id, choice] of dependencyOverrides)
			if (clearedConsumers.has(pluginNodeIndexKey(choice.consumer))) dependencyOverrides.delete(id)
		for (const choice of declared.dependencyOverrides ?? [])
			if (choice.provider !== null && clearedConsumers.has(pluginNodeIndexKey(choice.consumer)))
				dependencyOverrides.set(nodePolicyKey(choice), { ...choice, provider: null })
	}
	for (const choices of assignments.values())
		for (const choice of choices) dependencyOverrides.set(nodePolicyKey(choice), choice)
	return canonicalHostPolicyInput({
		...current,
		autoStart: [...autoStart.values()],
		forks: [...forks.values()],
		dependencyOverrides: [...dependencyOverrides.values()],
		...(!hostGraphPolicyEqual(previous, target, 'providerDefaults')
			? { providerDefaults: target.providerDefaults }
			: {}),
	})
}
