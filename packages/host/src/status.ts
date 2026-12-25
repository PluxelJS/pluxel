import {
	pluginDefinitionIndexKey,
	pluginNodeIndexKey,
	parsePluginNodeAddress,
	type Context,
	type PluginDefinitionAddress,
	type PluginNodeAddress,
} from '@pluxel/core'
import type { PluginCatalogSnapshot } from './catalog'
import type {
	HostOperationOptions,
	HostPluginGraphCommittedState,
	HostPluginGraphCommittedView,
	HostPluginGraphExclusiveSession,
} from './coordinator'
import { readHostRecentUpdates } from './recent-update'
import { requirePluginHostCoordinator } from './install'
import { readHostPluginLifecycleIssues, type HostPluginLifecycleDiagnostic } from './diagnostics'
import { indexHostGraphPolicy } from './state-helpers'
import {
	canonicalDefaultNode,
	pluginReconciliationIssueKey,
	type PluginActivationReason,
	type PluginReconciliationIssue,
	type PluginSessionIntent,
} from './reconcile'
import {
	clonePluginRecentUpdateSnapshot,
	UNREPORTED_PLUGIN_EXECUTION,
	type PluginExecutionSnapshot,
	type PluginRecentUpdateSnapshot,
	type RuntimeUpdateSnapshot,
} from './execution'
export type HostPluginAvailability = 'available' | 'unavailable'
export type HostPluginReconciliationCode =
	| PluginReconciliationIssue['kind']
	| HostPluginLifecycleDiagnostic['kind']
	| 'definition_unavailable'
	| 'control_analysis_failed'
	| 'control_source_changed'
export type HostPluginStatusIssue = Readonly<{
	id: string
	code: HostPluginReconciliationCode
	message: string
}>

export type HostPluginCatalogEntry = Readonly<{
	address: PluginNodeAddress
	displayName: string
	category?: string
	rootExportName: string
}>

export type HostPluginControlSnapshot = Readonly<{
	autoStart: boolean
	sessionIntent: PluginSessionIntent
	desiredState: 'running' | 'stopped'
	activationReason: PluginActivationReason | null
	lifecycleState: 'running' | 'stopped'
}>

export type HostPluginStatusSnapshot = HostPluginCatalogEntry &
	HostPluginControlSnapshot &
	Readonly<{
		availability: HostPluginAvailability
		issues: readonly HostPluginStatusIssue[]
		execution: PluginExecutionSnapshot
		recentUpdate: PluginRecentUpdateSnapshot | null
	}>

export type HostPluginStatusOverview = Readonly<{
	catalogRevision: number
	policyRevision: number
	statuses: readonly HostPluginStatusSnapshot[]
	summary: Readonly<{ total: number; running: number; stopped: number; autoStart: number }>
}>

export interface PluginRecentUpdateRead {
	latestUpdate?(): RuntimeUpdateSnapshot | null
	subscribeUpdates?(observer: (snapshot: RuntimeUpdateSnapshot | null) => void): () => void
	resolveRecentUpdate(address: PluginNodeAddress): PluginRecentUpdateSnapshot | null
}

type HostPluginCatalogView = Pick<
	HostPluginGraphCommittedState,
	| 'catalog'
	| 'declaredNodes'
	| 'definitionCategories'
	| 'graphPolicy'
	| 'sessionIntents'
	| 'desiredControl'
	| 'applied'
>

/** @internal Inputs shared by status and dependency-graph projection within one read. */
export type HostPluginStatusProjectionView = HostPluginCatalogView &
	Readonly<{
		reconciliation: readonly PluginReconciliationIssue[]
		isRunning: HostPluginGraphCommittedView['isRunning']
		lifecycleIssues?: readonly HostPluginLifecycleDiagnostic[]
		recentUpdate: PluginRecentUpdateRead | undefined
	}>

function createHostPluginStatusProjectionFromView(
	view: HostPluginStatusProjectionView,
	targetKeys?: ReadonlySet<string>,
) {
	const catalog = view.catalog
	const state = view.graphPolicy.snapshot
	const stateIndex = indexHostGraphPolicy(state)
	const issuesByNode = new Map<string, HostPluginStatusIssue[]>()
	for (const issue of view.reconciliation) {
		const addresses: PluginNodeAddress[] = []
		if ('consumer' in issue && issue.consumer !== undefined) addresses.push(issue.consumer)
		if ('provider' in issue) addresses.push(issue.provider)
		if ('node' in issue) addresses.push(issue.node)
		if (targetKeys && !addresses.some((address) => targetKeys.has(pluginNodeIndexKey(address))))
			continue
		const projected = Object.freeze({
			id: pluginReconciliationIssueKey(issue),
			code: issue.kind,
			message: issue.message,
		})
		const touched = new Set<string>()
		for (const address of addresses) {
			const key = pluginNodeIndexKey(address)
			if (targetKeys && !targetKeys.has(key)) continue
			if (touched.has(key)) continue
			touched.add(key)
			const nodeIssues = issuesByNode.get(key)
			if (nodeIssues) nodeIssues.push(projected)
			else issuesByNode.set(key, [projected])
		}
	}
	for (const issue of view.lifecycleIssues ?? []) {
		const key = pluginNodeIndexKey(issue.plugin)
		if (targetKeys && !targetKeys.has(key)) continue
		const issues = issuesByNode.get(key) ?? []
		issues.push(
			Object.freeze({
				id: issue.attachment
					? JSON.stringify([key, issue.kind, issue.partPath ?? [], issue.attachment.site])
					: JSON.stringify([key, issue.kind, issue.message]),
				code: issue.kind,
				message: issue.message,
			}),
		)
		issuesByNode.set(key, issues)
	}
	return {
		catalog,
		graphPolicy: view.graphPolicy,
		stateIndex,
		issuesByNode,
		isRunning: view.isRunning,
		sessionIntents: view.sessionIntents,
		desiredControl: view.desiredControl,
		recentUpdate: view.recentUpdate,
	}
}

function projectHostPluginStatus(
	entry: HostPluginCatalogEntry,
	projection: ReturnType<typeof createHostPluginStatusProjectionFromView>,
): HostPluginStatusSnapshot {
	const definition = projection.catalog.byDefinition.get(
		pluginDefinitionIndexKey(entry.address.definition),
	)
	const nodeKey = pluginNodeIndexKey(entry.address)
	const available =
		!!definition &&
		(entry.address.variant === 'default' ||
			(definition.candidate.declaration.forkable &&
				projection.stateIndex.forkNodeKeys.has(nodeKey)))
	const indexedIssues = projection.issuesByNode.get(nodeKey)
	const issues: HostPluginStatusIssue[] = indexedIssues ? [...indexedIssues] : []
	if (!definition && issues.length === 0) {
		issues.push(
			Object.freeze({
				id: `definition_unavailable:${nodeKey}`,
				code: 'definition_unavailable',
				message: 'Plugin definition is unavailable in the route catalog',
			}),
		)
	}
	const control = definition?.provenance.control
	if (
		control?.state === 'unavailable' &&
		(control.reason === 'analysis_failed' || control.reason === 'source_changed')
	) {
		issues.push(
			Object.freeze({
				id: `control:${nodeKey}:${control.reason}`,
				code:
					control.reason === 'analysis_failed'
						? 'control_analysis_failed'
						: 'control_source_changed',
				message:
					control.message ??
					(control.reason === 'analysis_failed'
						? 'Plugin control declaration analysis failed'
						: 'Plugin control declarations differ from the evaluated implementation input'),
			}),
		)
	}
	const recentUpdate = projection.recentUpdate?.resolveRecentUpdate(entry.address) ?? null
	return Object.freeze({
		...entry,
		...projectHostPluginControl(projection, nodeKey, projection.isRunning(entry.address)),
		availability: available ? 'available' : 'unavailable',
		issues: Object.freeze(issues),
		execution: definition?.provenance.execution ?? UNREPORTED_PLUGIN_EXECUTION,
		recentUpdate:
			recentUpdate === null
				? null
				: clonePluginRecentUpdateSnapshot(
						recentUpdate,
						`Recent update for ${pluginNodeIndexKey(entry.address)}`,
					),
	})
}

function projectHostPluginControl(
	view: Pick<HostPluginCatalogView, 'graphPolicy' | 'sessionIntents' | 'desiredControl'>,
	nodeKey: string,
	running: boolean,
): HostPluginControlSnapshot {
	const activationReason = view.desiredControl.get(nodeKey)?.activationReason ?? null
	return Object.freeze({
		autoStart: indexHostGraphPolicy(view.graphPolicy.snapshot).autoStartKeys.has(nodeKey),
		sessionIntent: view.sessionIntents.get(nodeKey)?.intent ?? 'inherit',
		desiredState: activationReason === null ? 'stopped' : 'running',
		activationReason,
		lifecycleState: running ? 'running' : 'stopped',
	})
}

export async function readHostPluginStatusOverview(
	ctx: Context,
	recentUpdate?: PluginRecentUpdateRead,
	options?: Pick<HostOperationOptions, 'signal'>,
	catalogFallback?: () => PluginCatalogSnapshot,
): Promise<HostPluginStatusOverview> {
	return await requirePluginHostCoordinator(ctx).readCommitted((view) => {
		const effectiveView =
			view.catalog.revision === 0 && catalogFallback
				? { ...view, catalog: catalogFallback() }
				: view
		const overview = hostPluginStatusOverviewFromView(
			committedHostPluginStatusView(ctx, effectiveView, recentUpdate),
		)
		return view.catalog.revision === 0 && catalogFallback
			? Object.freeze({ ...overview, catalogRevision: 0 })
			: overview
	}, options)
}

/** Only materialize diagnostics when a desired node failed admission. */
export function readUnreadyHostStatus(
	ctx: Context,
	recoverable: ReadonlySet<string>,
): Promise<HostPluginStatusOverview | undefined> {
	return requirePluginHostCoordinator(ctx).readCommitted((view) => {
		for (const [key, node] of view.desiredControl) {
			if (node.activationReason != null && !recoverable.has(key) && !view.isRunning(node.address))
				return hostPluginStatusOverviewFromView(committedHostPluginStatusView(ctx, view))
		}
		return undefined
	})
}

/** Capture lifecycle diagnostics and control facts together for all status readers. */
export function committedHostPluginStatusView(
	ctx: Context,
	view: HostPluginGraphCommittedView,
	recentUpdate?: PluginRecentUpdateRead,
): HostPluginStatusProjectionView {
	return {
		...view,
		lifecycleIssues: readHostPluginLifecycleIssues(ctx),
		recentUpdate: recentUpdate ?? readHostRecentUpdates(ctx),
	}
}

/** Read one known node from one committed view without projecting or sorting the catalog. */
export async function readHostPluginStatus(
	ctx: Context,
	address: PluginNodeAddress,
	recentUpdate?: PluginRecentUpdateRead,
	options?: Pick<HostOperationOptions, 'signal'>,
): Promise<HostPluginStatusSnapshot | null> {
	return await requirePluginHostCoordinator(ctx).readCommitted(
		(view) =>
			hostPluginStatusFromView(committedHostPluginStatusView(ctx, view, recentUpdate), address),
		options,
	)
}

/** @internal The exact counterpart of overview, using the same node projection. */
export function hostPluginStatusFromView(
	view: HostPluginStatusProjectionView,
	address: PluginNodeAddress,
): HostPluginStatusSnapshot | null {
	const entry = hostPluginCatalogEntryFromView(view, address)
	return entry
		? projectHostPluginStatus(
				entry,
				createHostPluginStatusProjectionFromView(
					view,
					new Set([pluginNodeIndexKey(entry.address)]),
				),
			)
		: null
}

/** @internal Read a mutation receipt's control state without presentation inventory or diagnostics. */
export function readHostPluginControl(
	session: Pick<HostPluginGraphExclusiveSession, 'state' | 'isRunning'>,
	address: PluginNodeAddress,
): HostPluginControlSnapshot | null {
	const view = session.state()
	const entry = hostPluginCatalogEntryFromView(view, address)
	return entry
		? projectHostPluginControl(
				view,
				pluginNodeIndexKey(entry.address),
				session.isRunning(entry.address),
			)
		: null
}

function hostPluginCatalogEntryFromView(
	view: HostPluginCatalogView,
	address: PluginNodeAddress,
): HostPluginCatalogEntry | null {
	const selectedAddress = parsePluginNodeAddress(address)
	const key = pluginNodeIndexKey(selectedAddress)
	const definition = view.catalog.byDefinition.get(
		pluginDefinitionIndexKey(selectedAddress.definition),
	)
	const stateIndex = indexHostGraphPolicy(view.graphPolicy.snapshot)
	const declared =
		!!definition && (selectedAddress.variant === 'default' || stateIndex.forkNodeKeys.has(key))
	if (
		!declared &&
		!view.declaredNodes?.has(key) &&
		!stateIndex.forkNodeKeys.has(key) &&
		!stateIndex.autoStartKeys.has(key) &&
		!view.sessionIntents.has(key) &&
		!view.desiredControl.has(key) &&
		!view.applied.nodes.has(key) &&
		!stateIndex.bindingNodes.has(key)
	)
		return null
	const definitionKey = pluginDefinitionIndexKey(selectedAddress.definition)
	const category =
		view.definitionCategories?.get(definitionKey) ??
		(declared ? definition.candidate.declaration.category : undefined)
	return {
		address: selectedAddress,
		displayName: declared
			? definition.candidate.declaration.displayName
			: selectedAddress.definition.exportName,
		...(category === undefined ? {} : { category }),
		rootExportName: selectedAddress.definition.exportName,
	}
}

/** @internal Projects status exclusively from one coordinator-pinned committed view. */
export function hostPluginStatusOverviewFromView(
	view: HostPluginStatusProjectionView,
): HostPluginStatusOverview {
	const projection = createHostPluginStatusProjectionFromView(view)
	const statuses = hostPluginCatalogEntriesFromView(view).map((entry) =>
		projectHostPluginStatus(entry, projection),
	)
	let running = 0
	let autoStart = 0
	for (const status of statuses) {
		if (status.lifecycleState === 'running') running++
		if (status.autoStart) autoStart++
	}
	return Object.freeze({
		catalogRevision: view.catalog.revision,
		policyRevision: view.graphPolicy.revision,
		statuses: Object.freeze(statuses),
		summary: Object.freeze({
			total: statuses.length,
			running,
			autoStart,
			stopped: statuses.length - running,
		}),
	})
}

/** @internal Projects a selected identity page, sharing the overview's status authority. */
export function hostPluginStatusesFromView(
	view: HostPluginStatusProjectionView,
	entries: readonly HostPluginCatalogEntry[],
): HostPluginStatusSnapshot[] {
	const projection = createHostPluginStatusProjectionFromView(
		view,
		new Set(entries.map((entry) => pluginNodeIndexKey(entry.address))),
	)
	return entries.map((entry) => projectHostPluginStatus(entry, projection))
}

/** Capture only the inputs that determine inventory and labels. Never retain runtime diagnostics. */
export function captureHostPluginCatalogIdentity({
	catalog,
	declaredNodes,
	definitionCategories,
	graphPolicy: { snapshot },
	sessionIntents,
	desiredControl,
	applied: { nodes },
}: HostPluginCatalogView) {
	return (next: HostPluginCatalogView): boolean =>
		next.catalog === catalog &&
		next.declaredNodes === declaredNodes &&
		next.definitionCategories === definitionCategories &&
		next.graphPolicy.snapshot === snapshot &&
		next.sessionIntents === sessionIntents &&
		next.desiredControl === desiredControl &&
		next.applied.nodes === nodes
}

/** @internal Enumerate catalog entries in the same order for overview and paginated discovery. */
export function hostPluginCatalogEntriesFromView(
	view: HostPluginCatalogView,
	query: Readonly<{ definition?: PluginDefinitionAddress; packageName?: string }> = {},
): HostPluginCatalogEntry[] {
	const state = view.graphPolicy.snapshot
	const stateIndex = indexHostGraphPolicy(state)
	const entries = new Map<string, HostPluginCatalogEntry>()
	const definitionKey = query.definition && pluginDefinitionIndexKey(query.definition)
	const add = (
		address: PluginNodeAddress,
		displayName = address.definition.exportName,
		declaredCategory?: string,
	): void => {
		const targetDefinitionKey = pluginDefinitionIndexKey(address.definition)
		if (definitionKey && targetDefinitionKey !== definitionKey) return
		const entry = address.definition.entry
		if (
			query.packageName !== undefined &&
			(entry.kind === 'source-entry' || entry.packageName !== query.packageName)
		)
			return
		const key = pluginNodeIndexKey(address)
		if (entries.has(key)) return
		const category = view.definitionCategories?.get(targetDefinitionKey) ?? declaredCategory
		entries.set(key, {
			address: parsePluginNodeAddress(address),
			displayName,
			...(category === undefined ? {} : { category }),
			rootExportName: address.definition.exportName,
		})
	}
	const selected = definitionKey ? view.catalog.byDefinition.get(definitionKey) : undefined
	const definitions = definitionKey ? (selected ? [selected] : []) : view.catalog.entries
	for (const entry of definitions) {
		const declaration = entry.candidate.declaration
		add(canonicalDefaultNode(declaration.address), declaration.displayName, declaration.category)
	}
	for (const address of state.forks) {
		const declaration = view.catalog.declarations.get(pluginDefinitionIndexKey(address.definition))
		add(address, declaration?.displayName, declaration?.category)
	}
	for (const address of view.declaredNodes?.values() ?? []) add(address)
	for (const address of state.autoStart) add(address)
	for (const entry of view.sessionIntents.values()) add(entry.address)
	for (const entry of view.desiredControl.values()) add(entry.address)
	for (const { address } of view.applied.nodes.values()) add(address)
	for (const address of stateIndex.bindingNodes.values()) add(address)

	// Keys are fixed-width lowercase hex index keys, so code-point order matches comparePluginNodeAddress.
	return [...entries.keys()]
		.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
		.map((key) => entries.get(key)!)
}
