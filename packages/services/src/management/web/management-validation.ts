import type {
	HostConfigState,
	HostInputMode,
	HostPendingDeployment,
	HostPluginConfigResultOk,
	HostNodePolicyTarget,
	HostPolicyInput,
	HostPolicyValues,
	HostPolicyField,
	HostStateConfigurationSnapshot,
} from '@pluxel/host'
import { summarizePluginControlBatch } from './control-batch'
import {
	comparePluginDefinitionAddress,
	comparePluginNodeAddress,
	formatPluginNodeReference,
	OutboundHttpError,
	parsePluginDefinitionAddress,
	parsePluginNodeAddress,
	pluginDefinitionIndexKey,
	pluginNodeIndexKey,
	type PluginDefinitionAddress,
	type PluginNodeAddress,
} from '@pluxel/core'
import {
	type AdminAccessOverview,
	type RuntimeSecurityClient,
	type SecurityAuditEvent,
	type SecurityOverview,
	type VaultAdminState,
} from './security'
import {
	type LogRangeResult,
	type LogStreamMeta,
	type RuntimeLogError,
	type RuntimeLogEvent,
	type RuntimeLogLine,
} from '@pluxel/core/logging/protocol'
import {
	type ConfigPresentationResult,
	type ConfigResult,
	type DeploymentReloadResult,
	type PolicyResult,
	type ConfigValidationErrors,
	type EnsureForkResult,
	type OutboundHttpActivity,
	type OutboundHttpEffectiveSettings,
	type OutboundHttpSaveResult,
	type OutboundHttpSettings,
	type OutboundHttpSnapshot,
	type PluginApplyReport,
	type PluginControlBatchResult,
	type PluginControlMutationFailure,
	type PluginControlMutationResult,
	type PluginControlMutationSuccess,
	type PluginControlSnapshot,
	type PluginDependencyGraphEdge,
	type PluginDependencyGraphNode,
	type PluginDependencyGraphSnapshot,
	type PluginConsumerRequirementState,
	type PluginConsumerRequirementsInspectionResult,
	type PluginDependencyMutationResult,
	type PluginProviderOption,
	type PluginProviderPolicyInfo,
	type PluginProviderPolicyInspectionResult,
	type PluginCatalogLayoutMutationResult,
	type PluginCatalogSection,
	type PluginCatalogSectionBasis,
	type PluginCatalogSnapshot,
	type PluginLogPolicyMutationResult,
	type PluginStatusIssue,
	type PluginStatusQueryResult,
	type PluginStatusSnapshot,
	type PluginStatePolicy,
	type RemoveForkResult,
	type RuntimeJsonObject,
	type RuntimeJsonValue,
	type RuntimePluginLogLevel,
	type VersionedPluginLogPolicySnapshot,
} from './protocol'
import {
	parsePluginApplyReportSnapshot,
	parseHostPersistenceResult,
	pluginApplyReportOutcome,
	HOST_POLICY_FIELDS,
	HOST_GLOBAL_POLICY_FIELDS,
	HOST_GRAPH_POLICY_FIELDS,
	HOST_EXECUTION_POLICY_FIELDS,
	clonePluginExecutionSnapshot,
	clonePluginRecentUpdateSnapshot,
} from '@pluxel/host/internal/protocol'
import {
	parseConfigPresentationPlanV3,
	parseConfigPortableData,
	parseConfigFieldPathSegments,
	parseRuntimePortableData,
	validateConfigPortableData,
	validateRuntimePortableData,
	RuntimeProtocolValidationError,
} from './validation'

const LOG_LEVELS = ['trace', 'debug', 'info', 'warning', 'error', 'fatal'] as const
const RUNTIME_LOG_LEVELS = [...LOG_LEVELS, 'off'] as const

export class OutboundHttpRevisionConflictError extends Error {
	readonly code = 'revision_conflict'

	constructor(message: string) {
		super(message)
		this.name = 'OutboundHttpRevisionConflictError'
	}
}

/** Validate and deep-freeze the Plugin catalog returned by the management RPC boundary. */
export function parsePluginCatalogSnapshot(input: unknown): PluginCatalogSnapshot {
	const value = rootRecord(input, 'plugin catalog')
	shape(value, ['plugins', 'sections', 'summary', 'statePolicy'], [], 'plugin catalog')
	const plugins = array(value.plugins, 'plugin catalog.plugins').map((item, index) =>
		pluginStatusSnapshot(item, `plugin catalog.plugins[${index}]`),
	)
	const knownNodes = new Set<string>()
	for (const plugin of plugins) {
		const nodeKey = pluginNodeIndexKey(plugin.address)
		if (knownNodes.has(nodeKey)) fail('plugin catalog contains a duplicate Plugin node')
		knownNodes.add(nodeKey)
	}
	const sections = array(value.sections, 'plugin catalog.sections').map((item, index) => {
		return pluginCatalogSection(item, `plugin catalog.sections[${index}]`)
	})
	validatePluginCatalogSections(sections, 'plugin catalog', knownNodes)
	const summary = object(value.summary, 'plugin catalog.summary')
	shape(summary, ['total', 'running', 'stopped', 'autoStart'], [], 'plugin catalog.summary')
	const total = nonNegativeInteger(summary.total, 'plugin catalog.summary.total')
	const running = nonNegativeInteger(summary.running, 'plugin catalog.summary.running')
	const stopped = nonNegativeInteger(summary.stopped, 'plugin catalog.summary.stopped')
	const autoStart = nonNegativeInteger(summary.autoStart, 'plugin catalog.summary.autoStart')
	if (total !== plugins.length || running + stopped !== total || autoStart > total) {
		fail('plugin catalog.summary is inconsistent with the catalog snapshot')
	}
	const policy = object(value.statePolicy, 'plugin catalog.statePolicy')
	shape(
		policy,
		[
			'readonly',
			'managedRevision',
			'mode',
			'providerDefaultsSource',
			'providerDefaultsShadowed',
			'nodeModes',
			'selections',
		],
		[],
		'plugin catalog.statePolicy',
	)
	const mode = policyModes(policy.mode, HOST_GRAPH_POLICY_FIELDS, 'plugin catalog.statePolicy.mode')
	return Object.freeze({
		plugins: Object.freeze(plugins),
		statePolicy: Object.freeze({
			readonly: boolean(policy.readonly, 'plugin catalog.statePolicy.readonly'),
			managedRevision: revisionToken(
				policy.managedRevision,
				'plugin catalog.statePolicy.managedRevision',
			),
			mode,
			providerDefaultsSource: literal(
				policy.providerDefaultsSource,
				POLICY_SOURCES,
				'plugin catalog.statePolicy.providerDefaultsSource',
			),
			providerDefaultsShadowed: boolean(
				policy.providerDefaultsShadowed,
				'plugin catalog.statePolicy.providerDefaultsShadowed',
			),
			...policyNodeMetadata(policy, mode, 'plugin catalog.statePolicy'),
		}),
		sections: Object.freeze(sections),
		summary: Object.freeze({ total, running, stopped, autoStart }),
	})
}

/** Validate and deep-freeze one Plugin status query result. */
export function parsePluginStatusQueryResult(input: unknown): PluginStatusQueryResult {
	const value = rootRecord(input, 'plugin status result')
	if (value.ok === true) {
		shape(value, ['ok', 'value'], [], 'plugin status result')
		return Object.freeze({
			ok: true,
			value:
				value.value === null
					? null
					: pluginStatusSnapshot(value.value, 'plugin status result.value'),
		})
	}
	if (value.ok === false) {
		shape(value, ['ok', 'code', 'state', 'error'], [], 'plugin status result')
		literal(value.code, ['invalid_input'], 'plugin status result.code')
		literal(value.state, ['unchanged'], 'plugin status result.state')
		return Object.freeze({
			ok: false,
			code: 'invalid_input',
			state: 'unchanged',
			error: text(value.error, 'plugin status result.error'),
		})
	}
	fail('plugin status result.ok must be boolean')
}

/** Validate and deep-freeze the committed Plugin dependency graph snapshot. */
export function parsePluginDependencyGraphSnapshot(input: unknown): PluginDependencyGraphSnapshot {
	const value = rootRecord(input, 'plugin dependency graph')
	shape(value, ['nodes', 'edges'], [], 'plugin dependency graph')

	const nodes = array(value.nodes, 'plugin dependency graph.nodes').map((item, index) =>
		pluginDependencyGraphNode(item, `plugin dependency graph.nodes[${index}]`),
	)
	const nodesByKey = new Map<string, PluginDependencyGraphNode>()
	let previousNode: PluginDependencyGraphNode | undefined
	for (const node of nodes) {
		const key = pluginNodeIndexKey(node.status.address)
		if (nodesByKey.has(key)) {
			fail('plugin dependency graph.nodes contains a duplicate node address')
		}
		if (
			previousNode &&
			comparePluginNodeAddress(previousNode.status.address, node.status.address) > 0
		) {
			fail('plugin dependency graph.nodes must be sorted by canonical node identity')
		}
		nodesByKey.set(key, node)
		previousNode = node
	}

	const edges = array(value.edges, 'plugin dependency graph.edges').map((item, index) =>
		pluginDependencyGraphEdge(item, `plugin dependency graph.edges[${index}]`),
	)
	const edgeKeys = new Set<string>()
	let previousEdge: PluginDependencyGraphEdge | undefined
	for (const edge of edges) {
		const key = pluginDependencyGraphEdgeKey(edge)
		if (edgeKeys.has(key)) {
			fail('plugin dependency graph.edges contains a duplicate consumer and requirement')
		}
		if (previousEdge && comparePluginDependencyGraphEdge(previousEdge, edge) > 0) {
			fail(
				'plugin dependency graph.edges must be sorted by canonical consumer and requirement identity',
			)
		}
		edgeKeys.add(key)
		previousEdge = edge
		validatePluginDependencyGraphEdgeMembership(edge, nodesByKey)
	}

	validatePluginDependencyGraphDag(nodes, edges)
	return Object.freeze({
		nodes: Object.freeze(nodes),
		edges: Object.freeze(edges),
	})
}

/** Validate and deep-freeze a Plugin catalog layout mutation result. */
export function parsePluginCatalogLayoutMutationResult(
	input: unknown,
): PluginCatalogLayoutMutationResult {
	const value = rootRecord(input, 'plugin catalog layout mutation result')
	if (value.ok === true) {
		shape(value, ['ok', 'sections'], [], 'plugin catalog layout mutation result')
		const sections = array(value.sections, 'plugin catalog layout mutation result.sections').map(
			(item, index) => {
				return pluginCatalogSection(
					item,
					`plugin catalog layout mutation result.sections[${index}]`,
				)
			},
		)
		validatePluginCatalogSections(sections, 'plugin catalog layout mutation result')
		return Object.freeze({
			ok: true,
			sections: Object.freeze(sections),
		})
	}
	if (value.ok !== false) fail('plugin catalog layout mutation result.ok must be boolean')
	shape(value, ['ok', 'code', 'state', 'error'], [], 'plugin catalog layout mutation result')
	const code = literal(
		value.code,
		['invalid_input', 'mutation_rejected', 'persistence_failed'],
		'plugin catalog layout mutation result.code',
	)
	const state = literal(
		value.state,
		code === 'persistence_failed' ? ['unknown'] : ['unchanged'],
		'plugin catalog layout mutation result.state',
	)
	return Object.freeze({
		ok: false,
		code,
		state,
		error: text(value.error, 'plugin catalog layout mutation result.error'),
	}) as PluginCatalogLayoutMutationResult
}

/** Validate and deep-freeze config query and mutation results. */
export function parseConfigResult(input: unknown): ConfigResult {
	validateConfigPortableData(input, 'config result', true)
	const value = object(input, 'config result')
	if (value.ok === true) return configSuccess(value)
	if (value.ok === false) return configFailure(value)
	fail('config result.ok must be boolean')
}

/** Policy input and adopted execution values remain separate across the transport. */
export function parsePolicyResult(input: unknown): PolicyResult {
	const value = rootRecord(input, 'policy result')
	if (value.ok === false) {
		const code = literal(
			value.code,
			[
				'invalid_input',
				'validation_failed',
				'mutation_rejected',
				'revision_conflict',
				'persistence_failed',
			],
			'policy result.code',
		)
		shape(
			value,
			[
				'ok',
				'code',
				'state',
				'message',
				'persistence',
				...(code === 'revision_conflict' ? ['managedRevision'] : []),
			],
			[],
			'policy result',
		)
		const persistence = persistenceResult(value.persistence, 'policy result.persistence')
		const message = text(value.message, 'policy result.message')
		if (code === 'persistence_failed') {
			const state = literal(value.state, ['unknown'], 'policy result.state')
			if (persistence.status !== 'unknown') fail('Inconsistent policy failure persistence')
			return Object.freeze({ ok: false, code, state, message, persistence })
		}
		const state = literal(value.state, ['unchanged'], 'policy result.state')
		if (persistence.status !== 'unchanged') fail('Inconsistent policy failure persistence')
		if (code === 'revision_conflict')
			return Object.freeze({
				ok: false,
				code,
				state,
				message,
				persistence,
				managedRevision: revisionToken(value.managedRevision, 'policy result.managedRevision'),
			})
		return Object.freeze({ ok: false, code, state, message, persistence })
	}
	if (value.ok !== true) fail('policy result.ok must be boolean')
	shape(
		value,
		[
			'ok',
			'readonly',
			'managedInput',
			'effective',
			'mode',
			'sources',
			'shadowedFields',
			'nodeModes',
			'selections',
			'managedRevision',
			'appliedExecution',
			'pendingExecutionFields',
			'application',
			'persistence',
		],
		['report'],
		'policy result',
	)
	const mode = policyModes(value.mode, HOST_POLICY_FIELDS, 'policy result.mode')
	const sources = object(value.sources, 'policy result.sources')
	shape(sources, HOST_GLOBAL_POLICY_FIELDS, [], 'policy result.sources')
	const parsedSources = Object.freeze(
		Object.fromEntries(
			HOST_GLOBAL_POLICY_FIELDS.map((field) => [
				field,
				literal(sources[field], POLICY_SOURCES, `policy result.sources.${field}`),
			]),
		),
	) as HostStateConfigurationSnapshot['sources']
	const effective = policyValues(value.effective, 'policy result.effective', true)
	const applied = object(value.appliedExecution, 'policy result.appliedExecution')
	shape(applied, HOST_EXECUTION_POLICY_FIELDS, [], 'policy result.appliedExecution')
	const appliedExecution = Object.freeze(
		Object.fromEntries(
			HOST_EXECUTION_POLICY_FIELDS.map((field) => [
				field,
				policyNumber(applied[field], field, `policy result.appliedExecution.${field}`),
			]),
		),
	) as HostStateConfigurationSnapshot['appliedExecution']
	const pendingExecutionFields = policyFields(
		value.pendingExecutionFields,
		HOST_EXECUTION_POLICY_FIELDS,
		'policy result.pendingExecutionFields',
	)
	const actualPending = HOST_EXECUTION_POLICY_FIELDS.filter(
		(field) => effective[field] !== appliedExecution[field],
	)
	if (
		actualPending.length !== pendingExecutionFields.length ||
		actualPending.some((field) => !pendingExecutionFields.includes(field))
	)
		fail('policy pending fields do not match adopted execution values')
	const application = literal(
		value.application,
		actualPending.length > 0 ? ['requires-host-recreation'] : ['applied'],
		'policy result.application',
	)
	const persistence = persistenceResult(value.persistence, 'policy result.persistence')
	if (persistence.status === 'unknown')
		fail('Successful policy result cannot have unknown persistence')
	return Object.freeze({
		ok: true,
		readonly: boolean(value.readonly, 'policy result.readonly'),
		managedInput: policyValues(value.managedInput, 'policy result.managedInput', false),
		effective,
		mode,
		sources: parsedSources,
		shadowedFields: policyFields(
			value.shadowedFields,
			HOST_GLOBAL_POLICY_FIELDS,
			'policy result.shadowedFields',
		),
		...policyNodeMetadata(value, mode, 'policy result'),
		managedRevision: revisionToken(value.managedRevision, 'policy result.managedRevision'),
		appliedExecution,
		pendingExecutionFields,
		application,
		persistence,
		...(value.report === undefined
			? {}
			: { report: pluginApplyReport(value.report, 'policy result.report') }),
	})
}

const POLICY_SOURCES = ['declared', 'saved', 'default'] as const

function policyModes<const Field extends HostPolicyField>(
	input: unknown,
	fields: readonly Field[],
	label: string,
): Readonly<Record<Field, HostInputMode>> {
	const value = object(input, label)
	shape(value, fields, [], label)
	return Object.freeze(
		Object.fromEntries(
			fields.map((field) => [field, literal(value[field], INPUT_MODES, `${label}.${field}`)]),
		),
	) as Readonly<Record<Field, HostInputMode>>
}

function policyNodeMetadata(
	input: Record<string, unknown>,
	modes: PluginStatePolicy['mode'],
	label: string,
): Pick<PluginStatePolicy, 'nodeModes' | 'selections'> {
	const byNode = new Map<string, HostInputMode>()
	const nodeModes = array(input.nodeModes, `${label}.nodeModes`).map((raw, index) => {
		const at = `${label}.nodeModes[${index}]`
		const item = object(raw, at)
		shape(item, ['node', 'mode'], [], at)
		const node = nodeAddress(item.node, `${at}.node`)
		const key = pluginNodeIndexKey(node)
		if (byNode.has(key)) fail(`${label}.nodeModes contains a duplicate node`)
		const mode = literal(item.mode, INPUT_MODES, `${at}.mode`)
		byNode.set(key, mode)
		return Object.freeze({ node, mode })
	})
	const targetKeys = new Set<string>()
	const selections = array(input.selections, `${label}.selections`).map((raw, index) => {
		const at = `${label}.selections[${index}]`
		const item = object(raw, at)
		shape(item, ['target', 'mode', 'source', 'shadowed'], [], at)
		const target = policyNodeTarget(item.target, `${at}.target`)
		const nodeKey = pluginNodeIndexKey('node' in target ? target.node : target.consumerAddress)
		const key =
			'requirementAddress' in target
				? `${target.field}:${nodeKey}:${pluginDefinitionIndexKey(target.requirementAddress)}`
				: `${target.field}:${nodeKey}`
		if (targetKeys.has(key)) fail(`${label}.selections contains a duplicate target`)
		targetKeys.add(key)
		const mode = literal(item.mode, INPUT_MODES, `${at}.mode`)
		if (mode !== (byNode.get(nodeKey) ?? modes[target.field]))
			fail(`${at}.mode does not match the target policy`)
		const source = literal(item.source, POLICY_SOURCES, `${at}.source`)
		const shadowed = boolean(item.shadowed, `${at}.shadowed`)
		if (source === 'saved' && (shadowed || mode === 'declared-only'))
			fail(`${at} has an inconsistent saved selection`)
		return Object.freeze({ target, mode, source, shadowed })
	})
	return { nodeModes: Object.freeze(nodeModes), selections: Object.freeze(selections) }
}

function policyNodeTarget(input: unknown, label: string): HostNodePolicyTarget {
	const value = object(input, label)
	const field = literal(
		value.field,
		['autoStart', 'forks', 'dependencyOverrides'],
		`${label}.field`,
	)
	if (field === 'dependencyOverrides') {
		shape(value, ['field', 'consumerAddress', 'requirementAddress'], [], label)
		return Object.freeze({
			field,
			consumerAddress: nodeAddress(value.consumerAddress, `${label}.consumerAddress`),
			requirementAddress: definitionAddress(
				value.requirementAddress,
				`${label}.requirementAddress`,
			),
		})
	}
	shape(value, ['field', 'node'], [], label)
	return field === 'forks'
		? Object.freeze({ field, node: forkAddress(value.node, `${label}.node`) })
		: Object.freeze({ field, node: nodeAddress(value.node, `${label}.node`) })
}

function revisionToken(input: unknown, label: string): string {
	const token = text(input, label)
	if (!token) fail(`${label} must not be empty`)
	return token
}
function policyFields<const T extends HostPolicyField>(
	input: unknown,
	allowed: readonly T[],
	label: string,
): readonly T[] {
	const fields = array(input, label).map((field) => literal(field, allowed, label))
	if (new Set(fields).size !== fields.length) fail(`${label} contains duplicate fields`)
	return Object.freeze(fields)
}
function policyNumber(input: unknown, field: string, label: string): number {
	const value = nonNegativeInteger(input, label)
	if (value < 1 || (field.endsWith('TimeoutMs') && value > 2_147_483_647))
		fail(`${label} is outside its supported range`)
	return value
}
function policyValues(input: unknown, label: string, complete: true): HostPolicyValues
function policyValues(input: unknown, label: string, complete: false): HostPolicyInput
function policyValues(
	input: unknown,
	label: string,
	complete: boolean,
): HostPolicyInput | HostPolicyValues {
	const value = object(input, label)
	shape(value, complete ? HOST_POLICY_FIELDS : [], complete ? [] : HOST_POLICY_FIELDS, label)
	const result: Record<string, unknown> = {}
	for (const field of HOST_POLICY_FIELDS) {
		if (!Object.hasOwn(value, field)) continue
		const fieldLabel = `${label}.${field}`
		if ((HOST_EXECUTION_POLICY_FIELDS as readonly string[]).includes(field)) {
			result[field] = policyNumber(value[field], field, fieldLabel)
			continue
		}
		const keys = new Set<string>()
		result[field] = Object.freeze(
			array(value[field], fieldLabel).map((raw, index) => {
				const entryLabel = `${fieldLabel}[${index}]`
				let parsed: unknown
				let key: string
				if (field === 'autoStart' || field === 'forks') {
					const setting = field === 'autoStart' ? 'autoStart' : 'deploy'
					const entry = complete ? undefined : object(raw, entryLabel)
					if (entry) shape(entry, ['node', setting], [], entryLabel)
					const identity = entry ? entry.node : raw
					const node =
						field === 'forks'
							? forkAddress(identity, entryLabel)
							: nodeAddress(identity, entryLabel)
					parsed = entry
						? Object.freeze({
								node,
								[setting]: boolean(entry[setting], `${entryLabel}.${setting}`),
							})
						: node
					key = pluginNodeIndexKey(node)
				} else if (field === 'providerDefaults') {
					const entry = object(raw, entryLabel)
					shape(entry, ['token', 'provider'], [], entryLabel)
					const token = definitionAddress(entry.token, `${entryLabel}.token`)
					parsed = Object.freeze({
						token,
						provider: nodeAddress(entry.provider, `${entryLabel}.provider`),
					})
					key = pluginDefinitionIndexKey(token)
				} else {
					const entry = object(raw, entryLabel)
					shape(entry, ['consumerAddress', 'requirementAddress', 'providerAddress'], [], entryLabel)
					const consumerAddress = nodeAddress(
						entry.consumerAddress,
						`${entryLabel}.consumerAddress`,
					)
					const requirementAddress = definitionAddress(
						entry.requirementAddress,
						`${entryLabel}.requirementAddress`,
					)
					parsed = Object.freeze({
						consumerAddress,
						requirementAddress,
						providerAddress:
							!complete && entry.providerAddress === null
								? null
								: nodeAddress(entry.providerAddress, `${entryLabel}.providerAddress`),
					})
					key = `${pluginNodeIndexKey(consumerAddress)}:${pluginDefinitionIndexKey(requirementAddress)}`
				}
				if (keys.has(key)) fail(`${fieldLabel} contains a duplicate target`)
				keys.add(key)
				return parsed
			}),
		)
	}
	return Object.freeze(result) as HostPolicyInput | HostPolicyValues
}

/** Validate and deep-freeze a config presentation query result. */
export function parseConfigPresentationResult(input: unknown): ConfigPresentationResult {
	const value = rootRecord(input, 'config presentation result')
	if (value.ok === true) {
		shape(value, ['ok', 'plan'], [], 'config presentation result')
		return Object.freeze({
			ok: true,
			plan: parseConfigPresentationPlanV3(value.plan),
		})
	}
	if (value.ok !== false) fail('config presentation result.ok must be boolean')
	shape(value, ['ok', 'code', 'message'], [], 'config presentation result')
	return Object.freeze({
		ok: false,
		code: literal(
			value.code,
			['invalid_input', 'node_unavailable', 'presentation_not_found'],
			'config presentation result.code',
		),
		message: text(value.message, 'config presentation result.message'),
	})
}

/** Validate and deep-freeze a consumer requirement inspection result. */
export function parsePluginConsumerRequirementsInspectionResult(
	input: unknown,
): PluginConsumerRequirementsInspectionResult {
	const value = rootRecord(input, 'consumer requirements inspection result')
	if (value.ok === true) {
		shape(value, ['ok', 'items'], [], 'consumer requirements inspection result')
		return Object.freeze({
			ok: true,
			items: Object.freeze(
				array(value.items, 'consumer requirements inspection result.items').map((item, index) =>
					consumerRequirementState(item, `consumer requirements inspection result.items[${index}]`),
				),
			) as PluginConsumerRequirementState[],
		})
	}
	return consumerRequirementsQueryFailure(value, 'consumer requirements inspection result')
}

/** Validate and deep-freeze a dependency/provider mutation result. */
export function parsePluginDependencyMutationResult(
	input: unknown,
): PluginDependencyMutationResult {
	const value = rootRecord(input, 'dependency mutation result')
	if (value.ok === true) {
		shape(value, ['ok', 'status', 'report'], [], 'dependency mutation result')
		literal(value.status, ['applied'], 'dependency mutation result.status')
		return Object.freeze({
			ok: true,
			status: 'applied',
			report: pluginApplyReport(value.report, 'dependency mutation result.report'),
		})
	}
	if (value.ok !== false) fail('dependency mutation result.ok must be boolean')
	shape(value, ['ok', 'code', 'state', 'error'], [], 'dependency mutation result')
	const code = literal(
		value.code,
		[
			'revision_conflict',
			'mutation_rejected',
			'policy_shadowed',
			'invalid_input',
			'consumer_unavailable',
			'provider_unavailable',
			'not_forkable',
			'requirement_not_found',
			'provider_incompatible',
			'fork_default_forbidden',
			'provider_default_requires_abstract',
			'provider_policy_unavailable',
			'graph_rejected',
			'persistence_failed',
		],
		'dependency mutation result.code',
	)
	const state = literal(
		value.state,
		code === 'persistence_failed' ? ['unknown'] : ['unchanged'],
		'dependency mutation result.state',
	)
	return Object.freeze({
		ok: false,
		code,
		state,
		error: text(value.error, 'dependency mutation result.error'),
	}) as PluginDependencyMutationResult
}

/** Validate and deep-freeze a provider policy inspection result. */
export function parsePluginProviderPolicyInspectionResult(
	input: unknown,
): PluginProviderPolicyInspectionResult {
	const value = rootRecord(input, 'provider policy inspection result')
	if (value.ok === true) {
		shape(value, ['ok', 'value'], [], 'provider policy inspection result')
		return Object.freeze({
			ok: true,
			value:
				value.value === null
					? null
					: providerPolicyInfo(value.value, 'provider policy inspection result.value'),
		})
	}
	if (value.ok !== false) fail('provider policy inspection result.ok must be boolean')
	shape(value, ['ok', 'code', 'state', 'error'], [], 'provider policy inspection result')
	return Object.freeze({
		ok: false,
		code: literal(
			value.code,
			['invalid_input', 'provider_policy_unavailable'],
			'provider policy inspection result.code',
		),
		state: literal(value.state, ['unchanged'], 'provider policy inspection result.state'),
		error: text(value.error, 'provider policy inspection result.error'),
	})
}

/** Validate and deep-freeze a fork creation/update result. */
export function parseEnsureForkResult(input: unknown): EnsureForkResult {
	const value = rootRecord(input, 'ensure fork result')
	if (value.ok === true) {
		shape(value, ['ok', 'status', 'fork', 'report'], [], 'ensure fork result')
		return Object.freeze({
			ok: true as const,
			status: literal(value.status, ['applied', 'deferred'], 'ensure fork result.status'),
			fork: forkNodeAddress(value.fork, 'ensure fork result.fork'),
			report: pluginApplyReport(value.report, 'ensure fork result.report'),
		})
	}
	if (value.ok !== false) fail('ensure fork result.ok must be boolean')
	shape(
		value,
		['ok', 'code', 'state', 'error'],
		value.code === 'invalid_config' ? ['errors'] : [],
		'ensure fork result',
	)
	const code = literal(
		value.code,
		[
			'invalid_config',
			'policy_shadowed',
			'invalid_input',
			'invalid_fork_address',
			'unlock_required',
			'definition_unavailable',
			'not_forkable',
			'consumer_unavailable',
			'provider_unavailable',
			'requirement_not_found',
			'provider_incompatible',
			'graph_rejected',
			'mutation_rejected',
			'revision_conflict',
			'persistence_failed',
		],
		'ensure fork result.code',
	)
	const state = literal(
		value.state,
		code === 'persistence_failed' ? ['unknown'] : ['unchanged'],
		'ensure fork result.state',
	)
	return Object.freeze({
		ok: false,
		code,
		state,
		error: text(value.error, 'ensure fork result.error'),
		...(value.errors === undefined
			? {}
			: { errors: configValidationErrors(value.errors, 'ensure fork result.errors') }),
	}) as EnsureForkResult
}

/** Validate and deep-freeze a fork removal result. */
export function parseRemoveForkResult(input: unknown): RemoveForkResult {
	const value = rootRecord(input, 'remove fork result')
	if (value.ok === true) return removeForkSuccess(value)
	if (value.ok === false) return removeForkFailure(value)
	fail('remove fork result.ok must be boolean')
}

/** Validate and deep-freeze a Plugin control batch result, including partial application. */
export function parsePluginControlBatchResult(input: unknown): PluginControlBatchResult {
	const value = rootRecord(input, 'plugin control batch result')
	if (Object.hasOwn(value, 'code')) {
		shape(
			value,
			['ok', 'status', 'code', 'state', 'error', 'results'],
			[],
			'plugin control batch result',
		)
		if (value.ok !== false) fail('invalid-input control batch result.ok must be false')
		literal(value.status, ['rejected'], 'plugin control batch result.status')
		literal(value.code, ['invalid_input'], 'plugin control batch result.code')
		literal(value.state, ['unchanged'], 'plugin control batch result.state')
		if (array(value.results, 'plugin control batch result.results').length > 0) {
			fail('plugin control batch invalid-input result must have an empty results array')
		}
		return Object.freeze({
			ok: false,
			status: 'rejected',
			code: 'invalid_input',
			state: 'unchanged',
			error: text(value.error, 'plugin control batch result.error'),
			results: Object.freeze([]) as [],
		})
	}
	shape(value, ['ok', 'status', 'results'], ['managedRevision'], 'plugin control batch result')
	const results = array(value.results, 'plugin control batch result.results').map((item, index) =>
		controlMutationResult(item, `plugin control batch result.results[${index}]`),
	)
	const batch = summarizePluginControlBatch(results)
	if (value.ok !== batch.ok || value.status !== batch.status)
		fail(
			`plugin control batch summary must match its results (ok: ${batch.ok}, status: ${batch.status})`,
		)
	return value.managedRevision === undefined
		? batch
		: Object.freeze({
				...batch,
				managedRevision: text(value.managedRevision, 'plugin control batch result.managedRevision'),
			})
}

/** Validate and deep-freeze the current logging policy snapshot. */
export function parseVersionedPluginLogPolicySnapshot(
	input: unknown,
): VersionedPluginLogPolicySnapshot {
	const value = rootRecord(input, 'logging policy snapshot')
	shape(
		value,
		['version', 'defaultLevel', 'overrides', 'revision', 'persistence'],
		[],
		'logging policy snapshot',
	)
	if (value.version !== 3) fail('logging policy snapshot.version must be 3')
	return Object.freeze({
		version: 3,
		defaultLevel: runtimeLogLevel(value.defaultLevel, 'logging policy snapshot.defaultLevel'),
		overrides: Object.freeze(
			array(value.overrides, 'logging policy snapshot.overrides').map((item, index) => {
				const label = `logging policy snapshot.overrides[${index}]`
				const override = object(item, label)
				shape(override, ['owner', 'level'], [], label)
				return Object.freeze({
					owner: nodeAddress(override.owner, `${label}.owner`),
					level: runtimeLogLevel(override.level, `${label}.level`),
				})
			}),
		) as Array<{ owner: PluginNodeAddress; level: RuntimePluginLogLevel }>,
		revision: nonNegativeInteger(value.revision, 'logging policy snapshot.revision'),
		persistence: literal(
			value.persistence,
			['none', 'clean', 'dirty', 'failed'],
			'logging policy snapshot.persistence',
		),
	})
}

/** Validate and deep-freeze the compact result returned by logging mutations. */
export function parsePluginLogPolicyMutationResult(input: unknown): PluginLogPolicyMutationResult {
	const value = rootRecord(input, 'logging policy mutation result')
	shape(value, ['revision', 'persistence'], [], 'logging policy mutation result')
	return Object.freeze({
		revision: nonNegativeInteger(value.revision, 'logging policy mutation result.revision'),
		persistence: literal(
			value.persistence,
			['none', 'clean', 'dirty', 'failed'],
			'logging policy mutation result.persistence',
		),
	})
}

export function parseOutboundHttpSnapshot(input: unknown): OutboundHttpSnapshot {
	return outboundHttpSnapshot(rootRecord(input, 'outbound HTTP snapshot'))
}

export function parseOutboundHttpSaveResult(input: unknown): OutboundHttpSaveResult {
	const label = 'outbound HTTP save result'
	const envelope = rootRecord(input, label)
	if (envelope.ok === false) {
		shape(envelope, ['ok', 'code', 'error'], [], label)
		const code = literal(
			envelope.code,
			['revision_conflict', 'management_disabled'],
			`${label}.code`,
		)
		const message = text(envelope.error, `${label}.error`)
		if (code === 'revision_conflict') throw new OutboundHttpRevisionConflictError(message)
		throw new OutboundHttpError(code, message)
	}
	shape(envelope, ['ok', 'value'], [], label)
	if (envelope.ok !== true) fail(`${label}.ok must be true`)
	const value = object(envelope.value, `${label}.value`)
	shape(value, ['snapshot'], ['cleanupError'], `${label}.value`)
	const snapshot = outboundHttpSnapshot(object(value.snapshot, `${label}.snapshot`))
	if (!snapshot.managed) fail(`${label}.snapshot must be managed`)
	return Object.freeze({
		snapshot,
		...(value.cleanupError === undefined
			? {}
			: { cleanupError: text(value.cleanupError, `${label}.cleanupError`) }),
	})
}

function outboundHttpSnapshot(value: Record<string, unknown>): OutboundHttpSnapshot {
	const label = 'outbound HTTP snapshot'
	const managed = boolean(value.managed, `${label}.managed`)
	const owner = nullableNodeAddress(value.owner, `${label}.owner`)
	if (!managed) {
		shape(value, ['managed', 'owner'], [], label)
		return Object.freeze({ managed: false, owner })
	}
	shape(
		value,
		['managed', 'records', 'revision', 'owner', 'settings', 'effective', 'limits', 'activity'],
		[],
		label,
	)
	const limits = object(value.limits, `${label}.limits`)
	shape(
		limits,
		['timeoutMs', 'maxConcurrentRequests', 'maxQueuedRequests', 'allowProxyChanges'],
		['allowedOrigins'],
		`${label}.limits`,
	)
	return Object.freeze({
		managed: true,
		records: literal(value.records, ['requests', 'summary', 'off'], `${label}.records`),
		revision: nonNegativeInteger(value.revision, `${label}.revision`),
		owner,
		settings: outboundHttpSettings(value.settings, `${label}.settings`),
		effective: outboundHttpEffectiveSettings(value.effective, `${label}.effective`),
		limits: Object.freeze({
			...outboundHttpOrigins(limits.allowedOrigins, `${label}.limits.allowedOrigins`),
			timeoutMs: nonNegativeInteger(limits.timeoutMs, `${label}.limits.timeoutMs`),
			maxConcurrentRequests: nonNegativeInteger(
				limits.maxConcurrentRequests,
				`${label}.limits.maxConcurrentRequests`,
			),
			maxQueuedRequests: nonNegativeInteger(
				limits.maxQueuedRequests,
				`${label}.limits.maxQueuedRequests`,
			),
			allowProxyChanges: boolean(limits.allowProxyChanges, `${label}.limits.allowProxyChanges`),
		}),
		activity: Object.freeze(
			array(value.activity, `${label}.activity`).map((entry, index) =>
				outboundHttpActivity(entry, `${label}.activity[${index}]`),
			),
		),
	})
}

function outboundHttpOrigins(
	input: unknown,
	label: string,
): Pick<OutboundHttpSettings, 'allowedOrigins'> {
	if (input === undefined) return {}
	return {
		allowedOrigins: Object.freeze(
			array(input, label).map((item, index) => text(item, `${label}[${index}]`)),
		),
	}
}

function outboundHttpHeaders(input: unknown, label: string): Readonly<Record<string, string>> {
	return Object.freeze(
		Object.fromEntries(
			Object.entries(object(input, label)).map(([key, value]) => [
				key,
				text(value, `${label}.${key}`),
			]),
		),
	)
}

function outboundHttpSettings(input: unknown, label: string): OutboundHttpSettings {
	const value = object(input, label)
	shape(value, [], ['allowedOrigins', 'timeoutMs', 'headers', 'proxyUrl'], label)
	return Object.freeze({
		...outboundHttpOrigins(value.allowedOrigins, `${label}.allowedOrigins`),
		...(value.timeoutMs === undefined
			? {}
			: { timeoutMs: nonNegativeInteger(value.timeoutMs, `${label}.timeoutMs`) }),
		...(value.headers === undefined
			? {}
			: { headers: outboundHttpHeaders(value.headers, `${label}.headers`) }),
		...(value.proxyUrl === undefined
			? {}
			: { proxyUrl: value.proxyUrl === null ? null : text(value.proxyUrl, `${label}.proxyUrl`) }),
	})
}

function outboundHttpEffectiveSettings(
	input: unknown,
	label: string,
): OutboundHttpEffectiveSettings {
	const value = object(input, label)
	shape(value, ['timeoutMs', 'headers', 'proxyUrl'], ['allowedOrigins'], label)
	return Object.freeze({
		...outboundHttpOrigins(value.allowedOrigins, `${label}.allowedOrigins`),
		timeoutMs: nonNegativeInteger(value.timeoutMs, `${label}.timeoutMs`),
		headers: outboundHttpHeaders(value.headers, `${label}.headers`),
		proxyUrl: value.proxyUrl === null ? null : text(value.proxyUrl, `${label}.proxyUrl`),
	})
}

function outboundHttpActivity(input: unknown, label: string): OutboundHttpActivity {
	const value = object(input, label)
	shape(
		value,
		['owner', 'lastAttemptAt', 'lastOrigin', 'received', 'failed', 'denied', 'lastOutcome'],
		['lastStatus', 'lastCode'],
		label,
	)
	return Object.freeze({
		owner: nodeAddress(value.owner, `${label}.owner`),
		lastAttemptAt: nonNegativeInteger(value.lastAttemptAt, `${label}.lastAttemptAt`),
		lastOrigin: text(value.lastOrigin, `${label}.lastOrigin`),
		received: nonNegativeInteger(value.received, `${label}.received`),
		failed: nonNegativeInteger(value.failed, `${label}.failed`),
		denied: nonNegativeInteger(value.denied, `${label}.denied`),
		lastOutcome: literal(
			value.lastOutcome,
			['response', 'failed', 'denied'],
			`${label}.lastOutcome`,
		),
		...(value.lastStatus === undefined
			? {}
			: { lastStatus: nonNegativeInteger(value.lastStatus, `${label}.lastStatus`) }),
		...(value.lastCode === undefined
			? {}
			: { lastCode: text(value.lastCode, `${label}.lastCode`) }),
	})
}

function pluginDependencyGraphNode(input: unknown, label: string): PluginDependencyGraphNode {
	const value = object(input, label)
	shape(value, ['status', 'effective'], [], label)
	const status = pluginStatusSnapshot(value.status, `${label}.status`)
	const effective = boolean(value.effective, `${label}.effective`)
	if (effective && (status.desiredState !== 'running' || status.availability !== 'available')) {
		fail(`${label} effective node must be desired running and available`)
	}
	return Object.freeze({ status, effective })
}

function pluginDependencyGraphEdge(input: unknown, label: string): PluginDependencyGraphEdge {
	const value = object(input, label)
	shape(value, ['consumer', 'requirement', 'mode', 'resolution', 'effective'], [], label)
	const consumer = nodeAddress(value.consumer, `${label}.consumer`)
	const requirement = definitionAddress(value.requirement, `${label}.requirement`)
	const mode = literal(value.mode, ['required', 'optional'], `${label}.mode`)
	const effective = boolean(value.effective, `${label}.effective`)
	const resolution = object(value.resolution, `${label}.resolution`)
	const state = literal(resolution.state, ['resolved', 'unresolved'], `${label}.resolution.state`)

	if (state === 'unresolved') {
		shape(resolution, ['state'], [], `${label}.resolution`)
		if (mode !== 'required') fail(`${label} optional edge must be resolved`)
		if (effective) fail(`${label} unresolved edge must be inactive`)
		return Object.freeze({
			consumer,
			requirement,
			mode: 'required',
			resolution: Object.freeze({ state: 'unresolved' }),
			effective: false,
		})
	}

	shape(resolution, ['state', 'provider', 'via'], [], `${label}.resolution`)
	const provider = nodeAddress(resolution.provider, `${label}.resolution.provider`)
	if (mode === 'optional') {
		const via = literal(resolution.via, ['direct'], `${label}.resolution.via`)
		return Object.freeze({
			consumer,
			requirement,
			mode,
			resolution: Object.freeze({ state, provider, via }),
			effective,
		})
	}

	const via = literal(
		resolution.via,
		['direct', 'provider-default', 'dependency-override'],
		`${label}.resolution.via`,
	)
	return Object.freeze({
		consumer,
		requirement,
		mode,
		resolution: Object.freeze({ state, provider, via }),
		effective,
	})
}

function validatePluginDependencyGraphEdgeMembership(
	edge: PluginDependencyGraphEdge,
	nodesByKey: ReadonlyMap<string, PluginDependencyGraphNode>,
): void {
	const consumer = nodesByKey.get(pluginNodeIndexKey(edge.consumer))
	if (!consumer) fail('plugin dependency graph edge consumer must exist in nodes')
	if (edge.resolution.state === 'unresolved') return

	const provider = nodesByKey.get(pluginNodeIndexKey(edge.resolution.provider))
	if (edge.mode === 'required' && !provider) {
		fail('plugin dependency graph resolved required edge provider must exist in nodes')
	}
	if (!edge.effective) return
	if (!consumer.effective) {
		fail('plugin dependency graph effective edge consumer must be an effective node')
	}
	if (!provider?.effective) {
		fail('plugin dependency graph effective edge provider must be an effective node')
	}
}

function validatePluginDependencyGraphDag(
	nodes: readonly PluginDependencyGraphNode[],
	edges: readonly PluginDependencyGraphEdge[],
): void {
	const incomingCount = new Map<string, number>()
	const outgoing = new Map<string, string[]>()
	for (const node of nodes) {
		if (!node.effective) continue
		const key = pluginNodeIndexKey(node.status.address)
		incomingCount.set(key, 0)
		outgoing.set(key, [])
	}
	for (const edge of edges) {
		if (!edge.effective || edge.resolution.state !== 'resolved') continue
		const consumerKey = pluginNodeIndexKey(edge.consumer)
		const providerKey = pluginNodeIndexKey(edge.resolution.provider)
		outgoing.get(consumerKey)!.push(providerKey)
		incomingCount.set(providerKey, incomingCount.get(providerKey)! + 1)
	}

	const ready: string[] = []
	for (const [key, count] of incomingCount) {
		if (count === 0) ready.push(key)
	}
	let visited = 0
	for (let index = 0; index < ready.length; index += 1) {
		const key = ready[index]!
		visited += 1
		for (const target of outgoing.get(key)!) {
			const next = incomingCount.get(target)! - 1
			incomingCount.set(target, next)
			if (next === 0) ready.push(target)
		}
	}
	if (visited !== incomingCount.size) {
		fail('plugin dependency graph effective node and edge subset must be a DAG')
	}
}

function pluginDependencyGraphEdgeKey(edge: PluginDependencyGraphEdge): string {
	return `${pluginNodeIndexKey(edge.consumer)}:${pluginDefinitionIndexKey(edge.requirement)}`
}

function comparePluginDependencyGraphEdge(
	left: PluginDependencyGraphEdge,
	right: PluginDependencyGraphEdge,
): number {
	const consumerOrder = comparePluginNodeAddress(left.consumer, right.consumer)
	return consumerOrder || comparePluginDefinitionAddress(left.requirement, right.requirement)
}

function pluginStatusSnapshot(input: unknown, label: string): PluginStatusSnapshot {
	const value = object(input, label)
	shape(
		value,
		[
			'address',
			'reference',
			'route',
			'displayName',
			'label',
			'rootExportName',
			'autoStart',
			'sessionIntent',
			'desiredState',
			'activationReason',
			'lifecycleState',
			'availability',
			'issues',
			'execution',
			'recentUpdate',
		],
		[],
		label,
	)
	const projectedLabel = object(value.label, `${label}.label`)
	shape(projectedLabel, ['title', 'text'], ['qualifier'], `${label}.label`)
	const control = pluginControlSnapshot(value, label)
	const address = nodeAddress(value.address, `${label}.address`)
	const reference = text(value.reference, `${label}.reference`)
	if (reference !== formatPluginNodeReference(address)) {
		fail(`${label}.reference must match its canonical address`)
	}
	return Object.freeze({
		address,
		reference,
		route: text(value.route, `${label}.route`),
		displayName: text(value.displayName, `${label}.displayName`),
		label: Object.freeze({
			title: text(projectedLabel.title, `${label}.label.title`),
			...(projectedLabel.qualifier === undefined
				? {}
				: { qualifier: text(projectedLabel.qualifier, `${label}.label.qualifier`) }),
			text: text(projectedLabel.text, `${label}.label.text`),
		}),
		rootExportName: text(value.rootExportName, `${label}.rootExportName`),
		...control,
		availability: literal(
			value.availability,
			['available', 'unavailable'],
			`${label}.availability`,
		),
		issues: Object.freeze(
			array(value.issues, `${label}.issues`).map((item, index) =>
				pluginStatusIssue(item, `${label}.issues[${index}]`),
			),
		),
		execution: pluginExecutionSnapshot(value.execution, `${label}.execution`),
		recentUpdate:
			value.recentUpdate === null
				? null
				: pluginRecentUpdateSnapshot(value.recentUpdate, `${label}.recentUpdate`),
	})
}

function pluginControlSnapshot(
	value: Readonly<Record<string, unknown>>,
	label: string,
): PluginControlSnapshot {
	const autoStart = boolean(value.autoStart, `${label}.autoStart`)
	const sessionIntent = literal(
		value.sessionIntent,
		['inherit', 'run', 'stop'],
		`${label}.sessionIntent`,
	)
	const desiredState = literal(value.desiredState, ['running', 'stopped'], `${label}.desiredState`)
	const activationReason = nullableLiteral(
		value.activationReason,
		['auto-start', 'session', 'dependency'],
		`${label}.activationReason`,
	)
	const lifecycleState = literal(
		value.lifecycleState,
		['running', 'stopped'],
		`${label}.lifecycleState`,
	)
	if ((desiredState === 'running') !== (activationReason !== null)) {
		fail(`${label}.desiredState is inconsistent with activationReason`)
	}
	if (sessionIntent === 'stop' && (desiredState !== 'stopped' || activationReason !== null)) {
		fail(`${label}.sessionIntent stop must suppress activation`)
	}
	if (sessionIntent === 'run' && (desiredState !== 'running' || activationReason !== 'session')) {
		fail(`${label}.sessionIntent run must activate for the session`)
	}
	if (activationReason === 'auto-start' && (sessionIntent !== 'inherit' || autoStart !== true)) {
		fail(`${label}.activationReason auto-start requires inherited auto-start policy`)
	}
	if (activationReason === 'dependency' && (sessionIntent !== 'inherit' || autoStart !== false)) {
		fail(`${label}.activationReason dependency requires inherited non-auto-start policy`)
	}
	if (sessionIntent === 'inherit' && autoStart && activationReason !== 'auto-start') {
		fail(`${label}.inherited auto-start policy must activate through auto-start`)
	}
	if (lifecycleState === 'running' && desiredState !== 'running') {
		fail(`${label}.lifecycleState running requires desiredState running`)
	}
	return Object.freeze({
		autoStart,
		sessionIntent,
		desiredState,
		activationReason,
		lifecycleState,
	})
}

function pluginStatusIssue(input: unknown, label: string): PluginStatusIssue {
	const value = object(input, label)
	shape(value, ['id', 'code', 'message'], [], label)
	return Object.freeze({
		id: text(value.id, `${label}.id`),
		code: literal(
			value.code,
			[
				'consumer_unavailable',
				'requirement_removed',
				'provider_unavailable',
				'provider_incompatible',
				'fork_not_allowed',
				'fork_default_forbidden',
				'provider_default_requires_abstract',
				'explicit_binding_invalid',
				'missing_required_provider',
				'definition_unavailable',
				'resolve-failed',
				'config-failed',
				'start-failed',
				'dependency-blocked',
				'drain-failed',
				'attachment-setup-failed',
				'attachment-cleanup-failed',
				'control_analysis_failed',
				'control_source_changed',
			],
			`${label}.code`,
		),
		message: text(value.message, `${label}.message`),
	})
}

function pluginExecutionSnapshot(input: unknown, label: string): PluginStatusSnapshot['execution'] {
	try {
		return clonePluginExecutionSnapshot(input, label)
	} catch (error) {
		fail(error instanceof Error ? error.message : `${label} is invalid`)
	}
}

function pluginRecentUpdateSnapshot(
	input: unknown,
	label: string,
): NonNullable<PluginStatusSnapshot['recentUpdate']> {
	try {
		return clonePluginRecentUpdateSnapshot(input, label)
	} catch (error) {
		fail(error instanceof Error ? error.message : `${label} is invalid`)
	}
}

function pluginCatalogSection(input: unknown, label: string): PluginCatalogSection {
	const value = object(input, label)
	shape(value, ['sectionId', 'name', 'basis', 'nodes'], [], label)
	return Object.freeze({
		sectionId: text(value.sectionId, `${label}.sectionId`),
		name: text(value.name, `${label}.name`),
		basis: pluginCatalogSectionBasis(value.basis, `${label}.basis`),
		nodes: Object.freeze(
			array(value.nodes, `${label}.nodes`).map((item, index) =>
				nodeAddress(item, `${label}.nodes[${index}]`),
			),
		),
	})
}

function pluginCatalogSectionBasis(input: unknown, label: string): PluginCatalogSectionBasis {
	const value = object(input, label)
	const kind = literal(value.kind, ['dependency', 'shared', 'manual'], `${label}.kind`)
	if (kind === 'dependency') {
		shape(value, ['kind', 'definition'], [], label)
		return Object.freeze({
			kind,
			definition: definitionAddress(value.definition, `${label}.definition`),
		})
	}
	shape(value, ['kind'], [], label)
	return Object.freeze({ kind })
}

function validatePluginCatalogSections(
	sections: readonly PluginCatalogSection[],
	label: string,
	knownNodes?: ReadonlySet<string>,
): void {
	const sectionIds = new Set<string>()
	const placedNodes = new Set<string>()
	const definitionSections = new Map<string, string>()
	for (const section of sections) {
		if (sectionIds.has(section.sectionId)) fail(`${label} contains duplicate section ids`)
		sectionIds.add(section.sectionId)
		for (const node of section.nodes) {
			const nodeKey = pluginNodeIndexKey(node)
			if (knownNodes && !knownNodes.has(nodeKey)) {
				fail(`${label} section references an unknown Plugin node`)
			}
			if (placedNodes.has(nodeKey)) fail(`${label} places one Plugin node more than once`)
			placedNodes.add(nodeKey)
			const definitionKey = pluginDefinitionIndexKey(node.definition)
			const previousSection = definitionSections.get(definitionKey)
			if (previousSection !== undefined && previousSection !== section.sectionId) {
				fail(`${label} splits one Plugin definition family across sections`)
			}
			definitionSections.set(definitionKey, section.sectionId)
		}
	}
}

function configSources(input: unknown): readonly import('@pluxel/host').HostConfigSource[] {
	if (input === undefined) return Object.freeze([])
	return Object.freeze(
		array(input, 'config result.sources').map((item) => {
			const source = object(item, 'config source')
			shape(source, ['owner', 'path', 'kind', 'readonly'], ['name'], 'config source')
			const path = array(source.path, 'config source.path').map((segment) =>
				text(segment, 'config source.path segment'),
			)
			if (path.some((segment) => ['__proto__', 'constructor', 'prototype'].includes(segment)))
				fail('Invalid config source path')
			return Object.freeze({
				owner: nodeAddress(source.owner, 'config source.owner'),
				path: Object.freeze(path),
				kind: literal(
					source.kind,
					['declaration', 'file', 'saved', 'memory', 'env'],
					'config source.kind',
				),
				readonly: boolean(source.readonly, 'config source.readonly'),
				...(source.name === undefined ? {} : { name: text(source.name, 'config source.name') }),
			})
		}),
	)
}

export function parseConfigRevisionNotice(
	input: unknown,
): import('@pluxel/host/internal').ConfigRevisionNotice {
	const value = rootRecord(input, 'config revision notification')
	shape(
		value,
		['managedRevision', 'desiredRevision', 'appliedRevision'],
		['forceRefresh'],
		'config revision notification',
	)
	if (value.forceRefresh !== undefined && value.forceRefresh !== true)
		fail('forceRefresh must be true')
	return Object.freeze({
		managedRevision: revisionToken(value.managedRevision, 'managedRevision'),
		desiredRevision: nonNegativeInteger(value.desiredRevision, 'desiredRevision'),
		appliedRevision: nullableNonNegativeInteger(value.appliedRevision, 'appliedRevision'),
		...(value.forceRefresh === true ? { forceRefresh: true as const } : {}),
	})
}

export function parseConfigState(input: unknown): HostConfigState {
	const value = rootRecord(input, 'config state')
	shape(value, ['readonly', 'managedRevision', 'document'], [], 'config state')
	return ownConfigState(value)
}

function ownConfigState(value: Record<string, unknown>): HostConfigState {
	return Object.freeze({
		readonly: boolean(value.readonly, 'config state.readonly'),
		managedRevision: revisionToken(value.managedRevision, 'config state.managedRevision'),
		document: deploymentObservation(value.document),
	})
}

function deploymentObservation(input: unknown): HostConfigState['document'] {
	const document = object(input, 'deployment observation')
	shape(document, ['state'], ['revision', 'error'], 'deployment observation')
	return Object.freeze({
		state: literal(
			document.state,
			['session', 'confirmed', 'pending-policy', 'rejected', 'unknown'],
			'deployment observation.state',
		),
		...(document.revision === undefined
			? {}
			: { revision: revisionToken(document.revision, 'deployment observation.revision') }),
		...(document.error === undefined
			? {}
			: { error: text(document.error, 'deployment observation.error') }),
	})
}

export function parsePendingDeployment(input: unknown): HostPendingDeployment | null {
	if (input === null) return null
	const label = 'pending deployment'
	const value = rootRecord(input, label)
	shape(value, ['revision', 'policy', 'policyChanges', 'configs'], [], label)
	return Object.freeze({
		revision: revisionToken(value.revision, label + '.revision'),
		policy: policyFields(value.policy, HOST_POLICY_FIELDS, label + '.policy'),
		policyChanges: Object.freeze(
			array(value.policyChanges, label + '.policyChanges').map((entry) => {
				const change = object(entry, 'changed policy setting')
				shape(change, ['path'], ['before', 'after'], 'changed policy setting')
				const path = Object.freeze(
					array(change.path, 'changed policy setting.path').map((part) =>
						text(part, 'policy path segment'),
					),
				)
				if (path.length === 0 || (change.before === undefined && change.after === undefined))
					fail('Changed policy setting requires a path and a before or after value')
				return Object.freeze({
					path,
					...(change.before === undefined ? {} : { before: policyDiffValue(change.before) }),
					...(change.after === undefined ? {} : { after: policyDiffValue(change.after) }),
				})
			}),
		),
		configs: Object.freeze(
			array(value.configs, label + '.configs').map((entry) => {
				const item = object(entry, 'changed config')
				shape(item, ['owner', 'change', 'paths'], [], 'changed config')
				return Object.freeze({
					owner: nodeAddress(item.owner, 'changed config.owner'),
					change: literal(item.change, ['added', 'changed', 'removed'], 'changed config.change'),
					paths: Object.freeze(
						array(item.paths, 'changed config.paths').map((path) =>
							parseConfigFieldPathSegments(path, 'changed config path'),
						),
					),
				})
			}),
		),
	})
}

function policyDiffValue(value: unknown): boolean | number | string | null {
	if (value === null) return null
	if (typeof value === 'string' || typeof value === 'boolean') return value
	return finiteNumber(value, 'policy setting')
}

export function parseDeploymentReload(input: unknown): DeploymentReloadResult {
	const label = 'deployment reload'
	const result = rootRecord(input, label)
	if (result.ok === false) {
		shape(result, ['ok', 'code', 'message', 'document'], [], label)
		return Object.freeze({
			ok: false,
			code: literal(
				result.code,
				['deployment_revision_conflict', 'deployment_rejected'],
				label + '.code',
			),
			message: text(result.message, label + '.message'),
			document: deploymentObservation(result.document),
		})
	}
	if (result.ok !== true) fail('deployment reload.ok must be boolean')
	shape(result, ['ok', 'value'], [], label)
	const value = object(result.value, label + '.value')
	shape(
		value,
		[
			'readonly',
			'managedRevision',
			'document',
			'changedNodes',
			'policyChanged',
			'applications',
			'report',
		],
		[],
		label + '.value',
	)
	return Object.freeze({
		ok: true,
		value: Object.freeze({
			...ownConfigState(value),
			changedNodes: Object.freeze(
				array(value.changedNodes, label + '.changedNodes').map((entry) =>
					nodeAddress(entry, 'changed node'),
				),
			),
			policyChanged: boolean(value.policyChanged, label + '.policyChanged'),
			applications: Object.freeze(
				array(value.applications, label + '.applications').map((entry) => {
					const item = object(entry, 'config adoption')
					shape(item, ['owner', 'application'], ['applyFailure'], 'config adoption')
					const application = literal(
						item.application,
						['applied', 'deferred', 'saved-not-applied'],
						'config adoption.application',
					)
					const failure = configApplyFailure(item.applyFailure, application)
					return Object.freeze({
						owner: nodeAddress(item.owner, 'config adoption.owner'),
						application,
						...(failure ? { applyFailure: failure } : {}),
					})
				}),
			),
			report: pluginApplyReport(value.report, label + '.report'),
		}),
	})
}

const CONFIG_VALUE_FIELDS = [
	'readonly',
	'mode',
	'managedInput',
	'effectiveInput',
	'config',
	'sources',
	'shadowedPaths',
	'managedRevision',
	'secrets',
] as const
const INPUT_MODES = ['declared-only', 'declared-first', 'saved-first'] as const

function persistenceResult(
	input: unknown,
	label: string,
): import('@pluxel/host').HostPersistenceResult {
	try {
		return parseHostPersistenceResult(input, label)
	} catch (error) {
		fail(errorMessage(error))
	}
}

function configValue(value: Record<string, unknown>) {
	return { ...configInput(value), config: configRecord(value.config, 'config result.config') }
}

function configRecord(input: unknown, label: string): RuntimeJsonObject {
	return parseConfigPortableData(object(input, label), label) as RuntimeJsonObject
}
function configSecrets(input: unknown): readonly import('@pluxel/host').HostConfigSecret[] {
	const paths = new Set<string>()
	return Object.freeze(
		array(input, 'config result.secrets').map((entry) => {
			const value = object(entry, 'config credential')
			shape(value, ['path', 'source', 'readonly'], ['name'], 'config credential')
			const path = parseConfigFieldPathSegments(value.path, 'config credential path')
			const key = JSON.stringify(path)
			if (paths.has(key)) fail('config result.secrets contains duplicate paths')
			paths.add(key)
			return Object.freeze({
				path,
				source: literal(
					value.source,
					['env', 'file', 'sealed', 'code', 'saved'],
					'credential source',
				),
				...(value.name === undefined ? {} : { name: text(value.name, 'credential source name') }),
				readonly: boolean(value.readonly, 'config credential.readonly'),
			})
		}),
	)
}

function configInput(value: Record<string, unknown>) {
	const managedRevision = text(value.managedRevision, 'config result.managedRevision')
	if (!managedRevision) fail('config result.managedRevision must not be empty')
	return {
		readonly: boolean(value.readonly, 'config result.readonly'),
		mode: literal(value.mode, INPUT_MODES, 'config result.mode'),
		managedInput:
			value.managedInput === null
				? null
				: configRecord(value.managedInput, 'config result.managedInput'),
		effectiveInput: configRecord(value.effectiveInput, 'config result.effectiveInput'),
		sources: configSources(value.sources),
		secrets: configSecrets(value.secrets),
		shadowedPaths: Object.freeze(
			array(value.shadowedPaths, 'config result.shadowedPaths').map((path) =>
				parseConfigFieldPathSegments(path, 'shadowed path'),
			),
		),
		managedRevision,
	}
}

function configApplyFailure(
	input: unknown,
	application: string,
): HostPluginConfigResultOk['applyFailure'] {
	if (input === undefined) return undefined
	if (application !== 'saved-not-applied') fail('applyFailure requires saved-not-applied')
	const failure = object(input, 'config apply failure')
	shape(failure, ['code', 'message'], ['path'], 'config apply failure')
	return Object.freeze({
		code: literal(
			failure.code,
			['listener_not_registered', 'listener_failed', 'generation_changed', 'restart_required'],
			'config apply failure.code',
		),
		message: text(failure.message, 'config apply failure.message'),
		...(failure.path === undefined
			? {}
			: {
					path: Object.freeze(
						array(failure.path, 'part path').map((key) => text(key, 'part path segment')),
					),
				}),
	})
}

function configSuccess(value: Record<string, unknown>): ConfigResult {
	shape(
		value,
		[
			'ok',
			...CONFIG_VALUE_FIELDS,
			'persistence',
			'application',
			'desiredRevision',
			'appliedRevision',
		],
		['report', 'applyFailure', 'adoptionSource'],
		'config result',
	)
	const application = literal(
		value.application,
		['applied', 'deferred', 'saved-not-applied'],
		'config result.application',
	)
	const applyFailure = configApplyFailure(value.applyFailure, application)
	const persistence = persistenceResult(value.persistence, 'config result.persistence')
	if (persistence.status === 'unknown')
		fail('Successful config result cannot have unknown persistence')
	return Object.freeze({
		ok: true,
		...configValue(value),
		persistence,
		application,
		desiredRevision: nonNegativeInteger(value.desiredRevision, 'config result.desiredRevision'),
		appliedRevision: nullableNonNegativeInteger(
			value.appliedRevision,
			'config result.appliedRevision',
		),
		...(value.report === undefined
			? {}
			: { report: pluginApplyReport(value.report, 'config result.report') }),
		...(applyFailure ? { applyFailure } : {}),
		...(value.adoptionSource === undefined
			? {}
			: {
					adoptionSource: literal(
						value.adoptionSource,
						['file', 'management', 'plugin', 'retry'] as const,
						'config result.adoptionSource',
					),
				}),
	})
}

function configFailure(value: Record<string, unknown>): ConfigResult {
	const code = literal(
		value.code,
		[
			'validation_failed',
			'invalid_input',
			'node_unavailable',
			'config_not_found',
			'mutation_rejected',
			'unlock_required',
			'revision_conflict',
			'persistence_failed',
		],
		'config result.code',
	)
	const message = text(value.message, 'config result.message')
	if (code === 'validation_failed') {
		shape(
			value,
			[
				'ok',
				'code',
				'state',
				'message',
				'errors',
				...CONFIG_VALUE_FIELDS.filter((field) => field !== 'config'),
			],
			[],
			'config result',
		)
		literal(value.state, ['unchanged'], 'config result.state')
		return Object.freeze({
			ok: false,
			code,
			state: 'unchanged',
			message,
			...configInput(value),
			errors: configValidationErrors(value.errors, 'config result.errors'),
		})
	}
	if (code === 'persistence_failed') {
		shape(
			value,
			[
				'ok',
				'code',
				'state',
				'message',
				...CONFIG_VALUE_FIELDS.filter((field) => field !== 'config'),
				'persistence',
			],
			[],
			'config result',
		)
		literal(value.state, ['unknown'], 'config result.state')
		const persistence = persistenceResult(value.persistence, 'config result.persistence')
		if (persistence.status !== 'unknown') fail('Failed config write requires unknown persistence')
		return Object.freeze({
			ok: false,
			code,
			state: 'unknown',
			message,
			...configInput(value),
			persistence,
		})
	}
	if (code === 'revision_conflict') {
		shape(value, ['ok', 'code', 'state', 'message', 'managedRevision'], [], 'config result')
		literal(value.state, ['unchanged'], 'config result.state')
		const managedRevision = text(value.managedRevision, 'config result.managedRevision')
		if (!managedRevision) fail('config result.managedRevision must not be empty')
		return Object.freeze({ ok: false, code, state: 'unchanged', message, managedRevision })
	}
	shape(value, ['ok', 'code', 'state', 'message'], [], 'config result')
	literal(value.state, ['unchanged'], 'config result.state')
	return Object.freeze({ ok: false, code, state: 'unchanged', message })
}

function configValidationErrors(input: unknown, label: string): ConfigValidationErrors {
	const fields = object(input, label)
	const output: Record<string, ConfigValidationErrors[string]> = {}
	for (const [fieldName, sectionsInput] of Object.entries(fields)) {
		const sectionLabel = `${label}.${fieldName}`
		const sections = object(sectionsInput, sectionLabel)
		const sectionOutput: Record<string, ConfigValidationErrors[string][string]> = {}
		for (const [sectionName, errorsInput] of Object.entries(sections)) {
			const errorsLabel = `${sectionLabel}.${sectionName}`
			const issues = array(errorsInput, errorsLabel).map((errorInput, index) => {
				const errorLabel = `${errorsLabel}[${index}]`
				const error = object(errorInput, errorLabel)
				shape(error, ['message', 'path'], [], errorLabel)
				const pathLabel = `${errorLabel}.path`
				return Object.freeze({
					message: text(error.message, `${errorLabel}.message`),
					path: Object.freeze(
						array(error.path, pathLabel).map((step, stepIndex) => {
							if (typeof step === 'string') return step
							if (typeof step === 'number' && Number.isFinite(step)) return step
							fail(`${pathLabel}[${stepIndex}] must be a string or finite number`)
						}),
					),
				})
			})
			defineRecordField(sectionOutput, sectionName, Object.freeze(issues))
		}
		defineRecordField(output, fieldName, Object.freeze(sectionOutput))
	}
	return Object.freeze(output)
}

function defineRecordField<Value>(record: Record<string, Value>, key: string, value: Value): void {
	Object.defineProperty(record, key, {
		value,
		enumerable: true,
		configurable: true,
		writable: true,
	})
}

function providerOption(input: unknown, label: string): PluginProviderOption {
	const value = object(input, label)
	shape(value, ['address', 'displayName', 'availability'], [], label)
	return Object.freeze({
		address: nodeAddress(value.address, `${label}.address`),
		displayName: text(value.displayName, `${label}.displayName`),
		availability: literal(
			value.availability,
			['available', 'unavailable'],
			`${label}.availability`,
		),
	})
}

function consumerRequirementState(input: unknown, label: string): PluginConsumerRequirementState {
	const value = object(input, label)
	shape(
		value,
		['requirement', 'kind', 'consumerOverride', 'inheritedProvider', 'options'],
		[],
		label,
	)
	return Object.freeze({
		requirement: definitionAddress(value.requirement, `${label}.requirement`),
		kind: literal(value.kind, ['plugin', 'abstract'], `${label}.kind`),
		consumerOverride: nullableNodeAddress(value.consumerOverride, `${label}.consumerOverride`),
		inheritedProvider: nullableNodeAddress(value.inheritedProvider, `${label}.inheritedProvider`),
		options: Object.freeze(
			array(value.options, `${label}.options`).map((item, index) =>
				providerOption(item, `${label}.options[${index}]`),
			),
		) as PluginProviderOption[],
	})
}

function consumerRequirementsQueryFailure(
	value: Record<string, unknown>,
	label: string,
): PluginConsumerRequirementsInspectionResult {
	if (value.ok !== false) fail(`${label}.ok must be boolean`)
	shape(value, ['ok', 'code', 'state', 'error'], [], label)
	return Object.freeze({
		ok: false,
		code: literal(value.code, ['invalid_input', 'consumer_unavailable'], `${label}.code`),
		state: literal(value.state, ['unchanged'], `${label}.state`),
		error: text(value.error, `${label}.error`),
	})
}

function providerPolicyInfo(input: unknown, label: string): PluginProviderPolicyInfo {
	const value = object(input, label)
	shape(value, ['token', 'defaultProvider', 'policyOwnerIsDefault', 'options'], [], label)
	return Object.freeze({
		token: definitionAddress(value.token, `${label}.token`),
		defaultProvider: nullableNodeAddress(value.defaultProvider, `${label}.defaultProvider`),
		policyOwnerIsDefault: boolean(value.policyOwnerIsDefault, `${label}.policyOwnerIsDefault`),
		options: Object.freeze(
			array(value.options, `${label}.options`).map((item, index) =>
				providerOption(item, `${label}.options[${index}]`),
			),
		) as PluginProviderOption[],
	})
}

function pluginApplyReport(input: unknown, label: string): PluginApplyReport {
	try {
		return parsePluginApplyReportSnapshot(input, label)
	} catch (error) {
		fail(errorMessage(error))
	}
}

function forkNodeAddress(input: unknown, label: string) {
	const node = nodeAddress(input, label)
	if (node.variant !== 'fork') fail(`${label} must be a fork node address`)
	return node
}

function removeForkSuccess(value: Record<string, unknown>): RemoveForkResult {
	const status = literal(
		value.status,
		['removed', 'removed-with-lifecycle-issues', 'already-absent'],
		'remove fork result.status',
	)
	shape(
		value,
		status === 'already-absent' ? ['ok', 'status', 'fork'] : ['ok', 'status', 'fork', 'report'],
		[],
		'remove fork result',
	)
	const fork = forkNodeAddress(value.fork, 'remove fork result.fork')
	return status === 'already-absent'
		? Object.freeze({ ok: true, status, fork })
		: Object.freeze({
				ok: true,
				status,
				fork,
				report: pluginApplyReport(value.report, 'remove fork result.report'),
			})
}

function removeForkFailure(value: Record<string, unknown>): RemoveForkResult {
	const code = literal(
		value.code,
		[
			'policy_shadowed',
			'invalid_input',
			'invalid_fork_address',
			'unlock_required',
			'graph_rejected',
			'fork_referenced',
			'mutation_rejected',
			'revision_conflict',
			'persistence_failed',
		],
		'remove fork result.code',
	)
	if (code === 'fork_referenced') {
		shape(value, ['ok', 'code', 'state', 'references', 'error'], [], 'remove fork result')
		literal(value.state, ['unchanged'], 'remove fork result.state')
		return Object.freeze({
			ok: false,
			code,
			state: 'unchanged',
			references: Object.freeze(
				array(value.references, 'remove fork result.references').map((item, index) => {
					const label = `remove fork result.references[${index}]`
					const reference = object(item, label)
					shape(reference, ['consumer', 'requirement'], [], label)
					return Object.freeze({
						consumer: nodeAddress(reference.consumer, `${label}.consumer`),
						requirement: definitionAddress(reference.requirement, `${label}.requirement`),
					})
				}),
			),
			error: text(value.error, 'remove fork result.error'),
		})
	}
	if (code === 'persistence_failed') {
		shape(value, ['ok', 'code', 'state', 'fork', 'error'], ['report'], 'remove fork result')
		return Object.freeze({
			ok: false,
			code,
			state: literal(
				value.state,
				['retained', 'stopped-retained', 'unknown'],
				'remove fork result.state',
			),
			fork: forkNodeAddress(value.fork, 'remove fork result.fork'),
			...(value.report === undefined
				? {}
				: { report: pluginApplyReport(value.report, 'remove fork result.report') }),
			error: text(value.error, 'remove fork result.error'),
		})
	}
	shape(value, ['ok', 'code', 'state', 'error'], [], 'remove fork result')
	literal(value.state, ['unchanged'], 'remove fork result.state')
	return Object.freeze({
		ok: false,
		code,
		state: 'unchanged',
		error: text(value.error, 'remove fork result.error'),
	})
}

function controlMutationResult(input: unknown, label: string): PluginControlMutationResult {
	const value = object(input, label)
	return value.ok === true
		? controlMutationSuccess(value, label)
		: controlMutationFailure(value, label)
}

function controlMutationSuccess(input: unknown, label: string): PluginControlMutationSuccess {
	const value = object(input, label)
	if (value.ok !== true) fail(`${label}.ok must be true`)
	shape(value, ['address', 'ok', 'status', 'report', 'control'], [], label)
	literal(value.status, ['applied'], `${label}.status`)
	const controlValue = object(value.control, `${label}.control`)
	shape(
		controlValue,
		['autoStart', 'sessionIntent', 'desiredState', 'activationReason', 'lifecycleState'],
		[],
		`${label}.control`,
	)
	const report = pluginApplyReport(value.report, `${label}.report`)
	if (pluginApplyReportOutcome(report).status !== 'applied')
		fail(`${label}.ok is inconsistent with the Host application report`)
	return Object.freeze({
		address: nodeAddress(value.address, `${label}.address`),
		ok: true,
		status: 'applied',
		report,
		control: pluginControlSnapshot(controlValue, `${label}.control`),
	})
}

function controlMutationFailure(input: unknown, label: string): PluginControlMutationFailure {
	const value = object(input, label)
	if (value.ok !== false) fail(`${label}.ok must be false`)
	if (value.code === 'lifecycle_failed') {
		shape(value, ['address', 'ok', 'code', 'status', 'error', 'report', 'control'], [], label)
		literal(value.status, ['applied-with-issues'], `${label}.status`)
		const report = pluginApplyReport(value.report, `${label}.report`)
		if (pluginApplyReportOutcome(report).status !== 'lifecycle_failed')
			fail(`${label}.code is inconsistent with the Host application report`)
		return Object.freeze({
			address: nodeAddress(value.address, `${label}.address`),
			ok: false,
			code: 'lifecycle_failed',
			status: 'applied-with-issues',
			error: text(value.error, `${label}.error`),
			report,
			control: pluginControlSnapshot(object(value.control, `${label}.control`), `${label}.control`),
		})
	}
	const hasReport = Object.hasOwn(value, 'report') || Object.hasOwn(value, 'control')
	shape(
		value,
		['address', 'ok', 'code', 'state', 'error', ...(hasReport ? ['report', 'control'] : [])],
		[],
		label,
	)
	const code = literal(
		value.code,
		[
			'revision_conflict',
			'mutation_rejected',
			'policy_shadowed',
			'plugin_not_found',
			'start_unavailable',
			'restart_unavailable',
			'node_unavailable',
			'graph_rejected',
			'persistence_failed',
		],
		`${label}.code`,
	)
	const state = literal(
		value.state,
		code === 'persistence_failed' ? ['unknown'] : ['unchanged'],
		`${label}.state`,
	)
	if (hasReport) {
		if (code !== 'persistence_failed')
			fail(`${label}.report is only valid for application uncertainty`)
		const report = pluginApplyReport(value.report, `${label}.report`)
		if (pluginApplyReportOutcome(report).status !== 'persistence_failed')
			fail(`${label}.code is inconsistent with the Host application report`)
		return Object.freeze({
			address: nodeAddress(value.address, `${label}.address`),
			ok: false,
			code: 'persistence_failed',
			state: 'unknown',
			error: text(value.error, `${label}.error`),
			report,
			control: pluginControlSnapshot(object(value.control, `${label}.control`), `${label}.control`),
		})
	}
	return Object.freeze({
		address: nodeAddress(value.address, `${label}.address`),
		ok: false,
		code,
		state,
		error: text(value.error, `${label}.error`),
	}) as PluginControlMutationFailure
}

/** Validate and deep-freeze the HTTP log-stream index. */
export function parseRuntimeLogStreamsIndex(
	input: unknown,
): Readonly<{ streams: readonly LogStreamMeta[] }> {
	const value = rootRecord(input, 'log streams index')
	shape(value, ['streams'], [], 'log streams index')
	return Object.freeze({
		streams: Object.freeze(
			array(value.streams, 'log streams index.streams').map((item, index) =>
				logStreamMeta(item, `log streams index.streams[${index}]`),
			),
		),
	})
}

/** Validate and deep-freeze HTTP log-stream metadata. */
export function parseLogStreamMeta(input: unknown): LogStreamMeta {
	return logStreamMeta(rootValue(input, 'log stream metadata'), 'log stream metadata')
}

/** Validate and deep-freeze an HTTP log range result. */
export function parseLogRangeResult(input: unknown): LogRangeResult {
	const value = rootRecord(input, 'log range result')
	if (value.ok === true) {
		shape(value, ['ok', 'streamId', 'epoch', 'fromSeq', 'nextSeq', 'lines'], [], 'log range result')
		return Object.freeze({
			ok: true,
			streamId: text(value.streamId, 'log range result.streamId'),
			epoch: nonNegativeInteger(value.epoch, 'log range result.epoch'),
			fromSeq: uint64Text(value.fromSeq, 'log range result.fromSeq'),
			nextSeq: uint64Text(value.nextSeq, 'log range result.nextSeq'),
			lines: Object.freeze(
				array(value.lines, 'log range result.lines').map((item, index) =>
					logLine(item, `log range result.lines[${index}]`),
				),
			) as RuntimeLogLine[],
		})
	}
	if (value.ok !== false) fail('log range result.ok must be boolean')
	shape(
		value,
		['ok', 'code'],
		['message', 'streamId', 'epoch', 'headSeq', 'tailSeq'],
		'log range result',
	)
	return Object.freeze({
		ok: false,
		code: literal(
			value.code,
			['epoch_mismatch', 'from_too_old', 'invalid'],
			'log range result.code',
		),
		...(value.message === undefined
			? {}
			: { message: text(value.message, 'log range result.message') }),
		...(value.streamId === undefined
			? {}
			: { streamId: text(value.streamId, 'log range result.streamId') }),
		...(value.epoch === undefined
			? {}
			: { epoch: nonNegativeInteger(value.epoch, 'log range result.epoch') }),
		...(value.headSeq === undefined
			? {}
			: { headSeq: uint64Text(value.headSeq, 'log range result.headSeq') }),
		...(value.tailSeq === undefined
			? {}
			: { tailSeq: uint64Text(value.tailSeq, 'log range result.tailSeq') }),
	})
}

/** Validate and deep-freeze one live log callback event. */
export function parseRuntimeLogEvent(input: unknown): RuntimeLogEvent {
	const value = rootRecord(input, 'log event')
	switch (value.type) {
		case 'append':
			shape(
				value,
				['type', 'streamId', 'epoch', 'fromSeq', 'nextSeq', 'lines'],
				[],
				'log append event',
			)
			return Object.freeze({
				type: 'append',
				streamId: text(value.streamId, 'log append event.streamId'),
				epoch: nonNegativeInteger(value.epoch, 'log append event.epoch'),
				fromSeq: uint64Text(value.fromSeq, 'log append event.fromSeq'),
				nextSeq: uint64Text(value.nextSeq, 'log append event.nextSeq'),
				lines: Object.freeze(
					array(value.lines, 'log append event.lines').map((item, index) =>
						logLine(item, `log append event.lines[${index}]`),
					),
				) as RuntimeLogLine[],
			})
		case 'gap':
			shape(value, ['type', 'streamId', 'epoch', 'missingFrom', 'missingTo'], [], 'log gap event')
			return Object.freeze({
				type: 'gap',
				streamId: text(value.streamId, 'log gap event.streamId'),
				epoch: nonNegativeInteger(value.epoch, 'log gap event.epoch'),
				missingFrom: uint64Text(value.missingFrom, 'log gap event.missingFrom'),
				missingTo: uint64Text(value.missingTo, 'log gap event.missingTo'),
			})
		case 'reset': {
			shape(
				value,
				[
					'type',
					'streamId',
					'bootId',
					'epoch',
					'headSeq',
					'tailSeq',
					'nextSeq',
					'count',
					'retention',
				],
				[],
				'log reset event',
			)
			const { type: _type, ...meta } = value
			return Object.freeze({ type: 'reset', ...logStreamMeta(meta, 'log reset event') })
		}
		default:
			fail('log event.type is unsupported')
	}
}

/** Validate and deep-freeze the security overview HTTP payload. */
export function parseSecurityOverview(input: unknown): SecurityOverview {
	const value = rootRecord(input, 'security overview')
	shape(value, ['adminAccess', 'vault'], [], 'security overview')
	const vault = object(value.vault, 'security overview.vault')
	if (vault.enabled !== true) fail('security overview.vault.enabled must be true')
	shape(vault, ['enabled', 'state'], [], 'security overview.vault')
	return Object.freeze({
		adminAccess: adminAccessOverview(value.adminAccess, 'security overview.adminAccess'),
		vault: Object.freeze({
			enabled: true as const,
			state: vaultAdminState(vault.state, 'security overview.vault.state'),
		}),
	})
}

/** Validate and deep-freeze the security audit list HTTP payload. */
export function parseSecurityAuditEvents(input: unknown): readonly SecurityAuditEvent[] {
	const value = rootArray(input, 'security audit events')
	return Object.freeze(
		value.map((item, index) => securityAuditEvent(item, `security audit events[${index}]`)),
	)
}

export function parseVaultScopeUsages(
	input: unknown,
): readonly import('@pluxel/core/vault').VaultScopeUsage[] {
	const list = rootArray(input, 'vault scopes')
	return Object.freeze(
		list.map((item, index) => {
			const label = `vault scopes[${index}]`
			const row = object(item, label)
			shape(row, ['owner', 'kvCount', 'blobCount', 'active'], ['namespace'], label)
			const namespace =
				row.namespace === undefined ? undefined : text(row.namespace, `${label}.namespace`)
			const kvCount =
				row.kvCount === null ? null : nonNegativeInteger(row.kvCount, `${label}.kvCount`)
			const blobCount =
				row.blobCount === null ? null : nonNegativeInteger(row.blobCount, `${label}.blobCount`)
			return Object.freeze({
				owner: nodeAddress(row.owner, `${label}.owner`),
				...(namespace === undefined ? {} : { namespace }),
				kvCount,
				blobCount,
				active: boolean(row.active, `${label}.active`),
			})
		}),
	)
}

export function parseVaultMetadata(input: unknown): import('@pluxel/core/vault').VaultMetadata {
	const scope = rootRecord(input, 'vault metadata')
	shape(scope, [], ['kv', 'blobs'], 'vault metadata')
	const kv =
		scope.kv === undefined
			? undefined
			: Object.freeze(
					array(scope.kv, 'kv').map((item) => {
						const row = object(item, 'KV metadata')
						shape(row, ['key', 'revision', 'writable', 'exists', 'source'], [], 'KV metadata')
						return Object.freeze({
							key: text(row.key, 'key'),
							revision: nonNegativeInteger(row.revision, 'revision'),
							writable: boolean(row.writable, 'writable'),
							exists: boolean(row.exists, 'exists'),
							source: literal(row.source, ['kv', 'env', 'file', 'code'], 'source'),
						})
					}),
				)
	const blobs =
		scope.blobs === undefined
			? undefined
			: Object.freeze(array(scope.blobs, 'blobs').map((item) => text(item, 'blob name')))
	return Object.freeze({ ...(kv && { kv }), ...(blobs && { blobs }) })
}

/** Validate and deep-freeze a Vault administration state HTTP payload. */
export function parseVaultAdminState(input: unknown): VaultAdminState {
	return vaultAdminState(rootValue(input, 'vault admin state'), 'vault admin state')
}

/** Validate and deep-freeze the public host-key HTTP payload. */
export function parseVaultPublicKeyResult(input: unknown): Readonly<{ publicKey: string }> {
	const value = rootRecord(input, 'vault public key result')
	shape(value, ['publicKey'], [], 'vault public key result')
	return Object.freeze({ publicKey: text(value.publicKey, 'vault public key result.publicKey') })
}

/** Validate and deep-freeze a generated Vault deploy key pair. */
export function parseVaultKeyPair(
	input: unknown,
): Awaited<ReturnType<RuntimeSecurityClient['vault']['generateDeployKey']>> {
	const value = rootRecord(input, 'vault key pair')
	shape(value, ['publicKey', 'privateKey', 'envName'], [], 'vault key pair')
	const pair = {
		publicKey: text(value.publicKey, 'vault key pair.publicKey'),
		privateKey: text(value.privateKey, 'vault key pair.privateKey'),
		envName: text(value.envName, 'vault key pair.envName'),
	}
	Object.defineProperty(pair, Symbol.for('nodejs.util.inspect.custom'), {
		value: () => ({ publicKey: pair.publicKey, envName: pair.envName, privateKey: '[REDACTED]' }),
	})
	return Object.freeze(pair)
}

function logStreamMeta(input: unknown, label: string): LogStreamMeta {
	const value = object(input, label)
	shape(
		value,
		['streamId', 'bootId', 'epoch', 'headSeq', 'tailSeq', 'nextSeq', 'count', 'retention'],
		[],
		label,
	)
	const retention = object(value.retention, `${label}.retention`)
	shape(retention, ['windowLines'], [], `${label}.retention`)
	return Object.freeze({
		streamId: text(value.streamId, `${label}.streamId`),
		bootId: text(value.bootId, `${label}.bootId`),
		epoch: nonNegativeInteger(value.epoch, `${label}.epoch`),
		headSeq: uint64Text(value.headSeq, `${label}.headSeq`),
		tailSeq: uint64Text(value.tailSeq, `${label}.tailSeq`),
		nextSeq: uint64Text(value.nextSeq, `${label}.nextSeq`),
		count: nonNegativeInteger(value.count, `${label}.count`),
		retention: Object.freeze({
			windowLines: nonNegativeInteger(retention.windowLines, `${label}.retention.windowLines`),
		}),
	})
}

function logLine(input: unknown, label: string): RuntimeLogLine {
	const value = object(input, label)
	shape(
		value,
		['streamId', 'epoch', 'seq', 'ts', 'level', 'category', 'msg'],
		[
			'name',
			'plugin',
			'pluginReference',
			'pluginLabel',
			'context',
			'message',
			'props',
			'error',
			'raw',
		],
		label,
	)
	return Object.freeze({
		streamId: text(value.streamId, `${label}.streamId`),
		epoch: nonNegativeInteger(value.epoch, `${label}.epoch`),
		seq: uint64Text(value.seq, `${label}.seq`),
		ts: finiteNumber(value.ts, `${label}.ts`),
		level: literal(value.level, LOG_LEVELS, `${label}.level`),
		category: Object.freeze(
			array(value.category, `${label}.category`).map((item, index) =>
				text(item, `${label}.category[${index}]`),
			),
		) as string[],
		...(value.name === undefined ? {} : { name: text(value.name, `${label}.name`) }),
		...(value.plugin === undefined ? {} : { plugin: nodeAddress(value.plugin, `${label}.plugin`) }),
		...(value.pluginReference === undefined
			? {}
			: { pluginReference: text(value.pluginReference, `${label}.pluginReference`) }),
		...(value.pluginLabel === undefined
			? {}
			: { pluginLabel: text(value.pluginLabel, `${label}.pluginLabel`) }),
		...(value.context === undefined ? {} : { context: text(value.context, `${label}.context`) }),
		msg: text(value.msg, `${label}.msg`),
		...(value.message === undefined
			? {}
			: {
					message: parseRuntimePortableData(
						array(value.message, `${label}.message`),
						`${label}.message`,
					) as unknown[],
				}),
		...(value.props === undefined ? {} : { props: portableRecord(value.props, `${label}.props`) }),
		...(value.error === undefined ? {} : { error: runtimeLogError(value.error, `${label}.error`) }),
		...(value.raw === undefined
			? {}
			: { raw: parseRuntimePortableData(value.raw, `${label}.raw`) }),
	})
}

function runtimeLogError(input: unknown, label: string): RuntimeLogError {
	const value = object(input, label)
	for (const key of ['name', 'message', 'stack'] as const) {
		if (value[key] !== undefined) text(value[key], `${label}.${key}`)
	}
	return parseRuntimePortableData(value, label) as RuntimeLogError
}

function adminAccessOverview(input: unknown, label: string): AdminAccessOverview {
	const value = object(input, label)
	shape(value, ['policy', 'provider'], [], label)
	const provider =
		value.provider === null
			? null
			: (() => {
					const item = object(value.provider, `${label}.provider`)
					shape(item, ['id', 'label', 'method', 'ready'], [], `${label}.provider`)
					return Object.freeze({
						id: text(item.id, `${label}.provider.id`),
						label: text(item.label, `${label}.provider.label`),
						method: literal(
							item.method,
							['oidc', 'password', 'password-totp'],
							`${label}.provider.method`,
						),
						ready: boolean(item.ready, `${label}.provider.ready`),
					})
				})()
	return Object.freeze({
		policy: literal(value.policy, ['provider-or-local-recovery'], `${label}.policy`),
		provider,
	})
}

function vaultAdminState(input: unknown, label: string): VaultAdminState {
	const value = object(input, label)
	shape(
		value,
		['backend', 'writable', 'present', 'unlocked', 'unlockedBy', 'deploy', 'hostIdentityPresent'],
		['reason', 'lastError'],
		label,
	)
	const deploy = object(value.deploy, `${label}.deploy`)
	shape(deploy, ['env', 'identityPresent', 'recipients'], [], `${label}.deploy`)
	const backend = literal(value.backend, ['bindings', 'sealed', 'encrypted'], `${label}.backend`)
	const writable = boolean(value.writable, `${label}.writable`)
	if (writable && backend !== 'encrypted') fail(`${label} backend is read-only`)
	return Object.freeze({
		backend,
		writable,
		present: boolean(value.present, `${label}.present`),
		unlocked: boolean(value.unlocked, `${label}.unlocked`),
		...(value.reason === undefined
			? {}
			: { reason: literal(value.reason, ['unlock_required'], `${label}.reason`) }),
		unlockedBy:
			value.unlockedBy === null
				? null
				: literal(value.unlockedBy, ['host', 'deploy'], `${label}.unlockedBy`),
		...(value.lastError === undefined
			? {}
			: { lastError: vaultStatusError(value.lastError, `${label}.lastError`) }),
		deploy: Object.freeze({
			env: text(deploy.env, `${label}.deploy.env`),
			identityPresent: boolean(deploy.identityPresent, `${label}.deploy.identityPresent`),
			recipients: Object.freeze(
				array(deploy.recipients, `${label}.deploy.recipients`).map((item, index) =>
					text(item, `${label}.deploy.recipients[${index}]`),
				),
			),
		}),
		hostIdentityPresent: boolean(value.hostIdentityPresent, `${label}.hostIdentityPresent`),
	})
}

function vaultStatusError(
	input: unknown,
	label: string,
): NonNullable<VaultAdminState['lastError']> {
	const value = object(input, label)
	shape(value, ['code', 'message'], [], label)
	return Object.freeze({
		code: text(value.code, `${label}.code`),
		message: text(value.message, `${label}.message`),
	})
}

function securityAuditEvent(input: unknown, label: string): SecurityAuditEvent {
	const value = object(input, label)
	shape(value, ['id', 'at', 'area', 'action', 'status', 'message'], ['mount', 'reason'], label)
	return Object.freeze({
		id: text(value.id, `${label}.id`),
		at: finiteNumber(value.at, `${label}.at`),
		area: literal(value.area, ['adminAccess', 'vault'], `${label}.area`),
		action: literal(
			value.action,
			[
				'authorize',
				'verify',
				'clear',
				'preflight',
				'unlock',
				'rekey',
				'metadata',
				'ensureHostKey',
				'generateDeployKey',
				'rotateDataKey',
				'rotateHostKey',
				'provision',
				'export',
				'compact',
			],
			`${label}.action`,
		),
		status: literal(value.status, ['success', 'failure', 'info'], `${label}.status`),
		...(value.mount === undefined ? {} : { mount: text(value.mount, `${label}.mount`) }),
		...(value.reason === undefined ? {} : { reason: text(value.reason, `${label}.reason`) }),
		message: text(value.message, `${label}.message`),
	})
}

function rootValue(input: unknown, label: string): RuntimeJsonValue {
	validateRuntimePortableData(input, label, true)
	return input
}

function rootRecord(input: unknown, label: string): Record<string, unknown> {
	return object(rootValue(input, label), label)
}

function rootArray(input: unknown, label: string): readonly RuntimeJsonValue[] {
	return array(rootValue(input, label), label)
}

function object(input: unknown, label: string): Record<string, unknown> {
	if (!input || typeof input !== 'object' || Array.isArray(input)) {
		fail(`${label} must be an object`)
	}
	return input as Record<string, unknown>
}

function array(input: unknown, label: string): readonly RuntimeJsonValue[] {
	if (!Array.isArray(input)) fail(`${label} must be an array`)
	return input as readonly RuntimeJsonValue[]
}

function portableRecord(input: unknown, label: string): RuntimeJsonObject {
	return parseRuntimePortableData(object(input, label), label) as RuntimeJsonObject
}

function shape(
	value: Record<string, unknown>,
	required: readonly string[],
	optional: readonly string[],
	label: string,
): void {
	const allowed = new Set([...required, ...optional])
	for (const key of Object.keys(value)) {
		if (!allowed.has(key)) fail(`${label} contains unsupported field ${key}`)
	}
	for (const key of required) {
		if (!Object.hasOwn(value, key)) fail(`${label}.${key} is required`)
	}
}

function text(input: unknown, label: string): string {
	if (typeof input !== 'string') fail(`${label} must be a string`)
	return input
}

function boolean(input: unknown, label: string): boolean {
	if (typeof input !== 'boolean') fail(`${label} must be boolean`)
	return input
}

function finiteNumber(input: unknown, label: string): number {
	if (typeof input !== 'number' || !Number.isFinite(input)) {
		fail(`${label} must be a finite number`)
	}
	return input
}

function nonNegativeInteger(input: unknown, label: string): number {
	if (!Number.isSafeInteger(input) || (input as number) < 0) {
		fail(`${label} must be a non-negative safe integer`)
	}
	return input as number
}

function nullableNonNegativeInteger(input: unknown, label: string): number | null {
	return input === null ? null : nonNegativeInteger(input, label)
}

function uint64Text(input: unknown, label: string): string {
	const value = text(input, label)
	if (!/^(?:0|[1-9]\d{0,19})$/.test(value)) fail(`${label} must be a uint64 string`)
	if (BigInt(value) > 18_446_744_073_709_551_615n) fail(`${label} exceeds uint64`)
	return value
}

function literal<const T extends string>(input: unknown, allowed: readonly T[], label: string): T {
	if (typeof input !== 'string' || !allowed.includes(input as T)) {
		fail(`${label} must be one of ${allowed.join(', ')}`)
	}
	return input as T
}

function nullableLiteral<const T extends string>(
	input: unknown,
	allowed: readonly T[],
	label: string,
): T | null {
	return input === null ? null : literal(input, allowed, label)
}

function nodeAddress(input: unknown, label: string): PluginNodeAddress {
	try {
		return parsePluginNodeAddress(input)
	} catch (error) {
		fail(`${label} is invalid: ${errorMessage(error)}`)
	}
}

function nullableNodeAddress(input: unknown, label: string): PluginNodeAddress | null {
	return input === null ? null : nodeAddress(input, label)
}

function forkAddress(input: unknown, label: string) {
	const node = nodeAddress(input, label)
	if (node.variant !== 'fork') fail(`${label} requires a fork node`)
	return node
}

function definitionAddress(input: unknown, label: string): PluginDefinitionAddress {
	try {
		return parsePluginDefinitionAddress(input)
	} catch (error) {
		fail(`${label} is invalid: ${errorMessage(error)}`)
	}
}

function runtimeLogLevel(input: unknown, label: string): RuntimePluginLogLevel {
	return literal(input, RUNTIME_LOG_LEVELS, label)
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : 'unknown validation failure'
}

function fail(message: string): never {
	throw new RuntimeProtocolValidationError(message)
}
