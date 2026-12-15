import { type Locale } from '#i18n'
import { m } from '#i18n/messages'
import {
	ActionIcon,
	Alert,
	Badge,
	Box,
	Button,
	Center,
	CloseButton,
	Group,
	Loader,
	Paper,
	SegmentedControl,
	Stack,
	Text,
	TextInput,
	Tooltip,
} from '@mantine/core'
import {
	IconAlertTriangle,
	IconArrowRight,
	IconSearch,
	IconTerminal2,
	IconX,
} from '@tabler/icons-react'
import { lazy, Suspense, useEffect, useEffectEvent, useMemo, useState } from 'react'
import { formatPluginDefinitionReference } from '@pluxel/core'
import { EmptyState, ErrorState } from '../../components'
import { buildPluginLogsHref } from '../../workbench/paths'
import { useOptionalAppLocale } from '../frames/AppLocaleProvider'
import { RouterLinkAdapter } from '../router/RouterLinkAdapter'
import { RefreshAction } from '../workbench/RefreshAction'
import { usePluginDependencyGraph } from '../plugins/pluginDependencyGraph'
import {
	buildPluginGraphVisualModel,
	describePluginGraphNode,
	filterPluginGraphVisualModel,
	pluginGraphSelectionKey,
	rebasePluginGraphSelection,
	resolvePluginGraphFocus,
	searchPluginGraphNodes,
	type ManualPluginGraphSelection,
	type PluginGraphModeFilter,
	type PluginGraphSelection,
	type PluginGraphVisualModel,
	type PluginGraphView,
} from './pluginGraphModel'
import { isBlockingAttention, pluginAttention } from '../plugins/pluginOverviewModel'
import { parsePluginGraphFocus } from './pluginGraphRoute'

const PluginGraphRenderer = lazy(() =>
	import('./PluginGraphRenderer').then((module) => ({ default: module.PluginGraphRenderer })),
)

function isProblemGraphNode(node: PluginGraphVisualModel['nodes'][number]): boolean {
	if (node.kind !== 'plugin') return true
	const presentation = describePluginGraphNode(node)
	return (
		presentation.state === 'error' ||
		presentation.state === 'attention' ||
		presentation.state === 'unavailable' ||
		presentation.state === 'missing'
	)
}

export function PluginGraphScreen({ pathname }: { pathname: string }) {
	const locale = useOptionalAppLocale()
	const opts = { locale }
	const graphState = usePluginDependencyGraph()
	const [view, setView] = useState<PluginGraphView>('effective')
	const [mode, setMode] = useState<PluginGraphModeFilter>('all')
	const [onlyProblems, setOnlyProblems] = useState(false)
	const [search, setSearch] = useState('')
	const [searchActiveIdx, setSearchActiveIdx] = useState(0)
	const [manualSelectionKey, setManualSelectionKey] =
		useState<ManualPluginGraphSelection>(undefined)
	const baseModel = useMemo(
		() => (graphState.graph ? buildPluginGraphVisualModel(graphState.graph, view, mode) : null),
		[graphState.graph, mode, view],
	)
	const problemNodes = useMemo(
		() => (baseModel ? baseModel.nodes.filter(isProblemGraphNode) : []),
		[baseModel],
	)
	const hiddenDeclarationProblemCount = useMemo(() => {
		if (!graphState.graph || view !== 'effective') return 0
		const declarationModel = buildPluginGraphVisualModel(graphState.graph, 'declaration', mode)
		const visibleProblemIds = new Set(problemNodes.map((n) => n.id))
		return declarationModel.nodes.filter(
			(node) => isProblemGraphNode(node) && !visibleProblemIds.has(node.id),
		).length
	}, [graphState.graph, mode, problemNodes, view])
	const nonBlockingDiagnostics = useMemo(() => {
		if (!baseModel) return []
		const grouped = new Map<string, { label: string; message: string; count: number }>()
		for (const node of baseModel.nodes) {
			if (node.kind !== 'plugin') continue
			const attention = pluginAttention(node.node.status, locale)
			if (!attention || isBlockingAttention(attention)) continue
			const msg = attention.message ?? ''
			const key = `${attention.label}::${msg}`
			const existing = grouped.get(key)
			if (existing) existing.count += 1
			else grouped.set(key, { label: attention.label, message: msg, count: 1 })
		}
		return [...grouped.values()].sort((a, b) => b.count - a.count)
	}, [baseModel, locale])
	const model = useMemo<PluginGraphVisualModel | null>(() => {
		if (!baseModel || !onlyProblems) return baseModel
		const keepIds = new Set<string>()
		for (const { id } of problemNodes) {
			keepIds.add(id)
			for (const edge of baseModel.incomingById.get(id) ?? []) keepIds.add(edge.source)
			for (const edge of baseModel.outgoingById.get(id) ?? []) keepIds.add(edge.target)
		}
		return filterPluginGraphVisualModel(baseModel, keepIds)
	}, [baseModel, onlyProblems, problemNodes])

	const routeFocus = useMemo(() => parsePluginGraphFocus(pathname), [pathname])
	const routeSelection = useMemo(
		() => (model ? resolvePluginGraphFocus(model, routeFocus) : null),
		[model, routeFocus],
	)
	const rebasedSelection = useMemo(
		() => (model ? rebasePluginGraphSelection(model, manualSelectionKey, routeSelection) : null),
		[manualSelectionKey, model, routeSelection],
	)
	const selection = rebasedSelection?.selection ?? null
	const searchResults = useMemo(
		() => (model && search.trim() ? searchPluginGraphNodes(model, search).slice(0, 8) : []),
		[model, search],
	)

	useEffect(() => {
		setSearchActiveIdx(0)
	}, [search])

	useEffect(() => {
		if (rebasedSelection && rebasedSelection.manualSelectionKey !== manualSelectionKey) {
			setManualSelectionKey(rebasedSelection.manualSelectionKey)
		}
	}, [manualSelectionKey, rebasedSelection])

	const revealRouteFocus = useEffectEvent(() => {
		if (!graphState.graph || !routeFocus || routeSelection) return
		const declarationModel = buildPluginGraphVisualModel(graphState.graph, 'declaration', 'all')
		const target = resolvePluginGraphFocus(declarationModel, routeFocus)
		if (!target) return
		const effective = target.kind === 'edge' ? target.edge.effective : target.node.effective
		if (!effective) setView('declaration')
		if (target.kind === 'edge' && mode !== target.edge.mode) setMode('all')
		setOnlyProblems(false)
	})

	// Reveal a deep link on navigation or first load. Later filters belong to the user.
	useEffect(() => {
		setManualSelectionKey(undefined)
		if (graphState.hasSnapshot) revealRouteFocus()
	}, [graphState.hasSnapshot, pathname])

	const viewOptions = [
		{ value: 'effective', label: m['graph.viewEffective']({}, opts) },
		{ value: 'declaration', label: m['graph.viewDeclaration']({}, opts) },
	]
	const modeOptions = [
		{ value: 'all', label: m['graph.modeAll']({}, opts) },
		{ value: 'required', label: m['graph.modeRequired']({}, opts) },
		{ value: 'optional', label: m['graph.modeOptional']({}, opts) },
	]

	if (!graphState.hasSnapshot && graphState.isLoading) {
		return (
			<Center className="plx-pluginGraphState">
				<Stack gap="xs" align="center">
					<Loader size="sm" />
					<Text c="dimmed" size="sm">
						{m['graph.loading']({}, opts)}
					</Text>
				</Stack>
			</Center>
		)
	}

	if (!graphState.hasSnapshot || !model) {
		return (
			<ErrorState
				title={m['graph.unavailableTitle']({}, opts)}
				message={graphState.error ?? m['graph.unavailableFallback']({}, opts)}
				onRetry={() => void graphState.refetch()}
				minHeight="100%"
			/>
		)
	}

	return (
		<div className="plx-pluginGraphPage">
			<Box className="plx-pluginGraphToolbar">
				<Group
					className="plx-pluginGraphToolbar__row"
					justify="space-between"
					align="center"
					wrap="wrap"
					gap="xs"
				>
					<Stack gap={2} className="plx-pluginGraphToolbar__heading">
						<Group gap="xs" wrap="wrap">
							<Text fw={650}>{m['nav.pages.pluginGraph']({}, opts)}</Text>
							<Badge variant="light" color="gray">
								{m['graph.nodesEdges'](
									{ count: model.nodes.length, count2: model.edges.length },
									{ locale },
								)}
							</Badge>
							{(onlyProblems || problemNodes.length > 0) && (
								<Button
									size="compact-xs"
									radius="xl"
									variant={onlyProblems ? 'filled' : 'light'}
									color="red"
									aria-pressed={onlyProblems}
									leftSection={<IconAlertTriangle size={12} />}
									onClick={() => {
										setOnlyProblems((prev) => !prev)
										setManualSelectionKey(undefined)
									}}
								>
									{m['graph.onlyProblems']({}, opts)} ({problemNodes.length})
								</Button>
							)}
							{hiddenDeclarationProblemCount > 0 && (
								<Button
									size="compact-xs"
									radius="xl"
									variant="light"
									color="red"
									leftSection={<IconAlertTriangle size={12} />}
									onClick={() => {
										setView('declaration')
										setOnlyProblems(true)
										setManualSelectionKey(undefined)
									}}
								>
									{m['graph.inactiveFailuresDeclarationView'](
										{ hiddenDeclarationProblemCount },
										{ locale },
									)}
								</Button>
							)}
							{nonBlockingDiagnostics.length > 0 && (
								<Tooltip
									multiline
									maw={420}
									label={nonBlockingDiagnostics
										.map((group) => `${group.label} (${group.count}): ${group.message}`)
										.join('\n')}
								>
									<Badge variant="light" color="yellow" size="sm" style={{ cursor: 'default' }}>
										{m['graph.nonBlockingNotices'](
											{ value: nonBlockingDiagnostics.reduce((sum, g) => sum + g.count, 0) },
											{ locale },
										)}
									</Badge>
								</Tooltip>
							)}
							{graphState.isStale ? (
								<Badge variant="outline" color="yellow">
									{m['graph.stale']({}, { locale })}
								</Badge>
							) : null}
						</Group>
						<Text size="xs" c="dimmed">
							{m['graph.edgesPointFromProviderTo']({}, { locale })}
						</Text>
					</Stack>
					<Group className="plx-pluginGraphToolbar__controls" gap="xs" wrap="wrap" align="center">
						<Box className="plx-pluginGraphSearch">
							<TextInput
								size="xs"
								value={search}
								onChange={(event) => setSearch(event.currentTarget.value)}
								leftSection={<IconSearch size={14} />}
								rightSection={
									search ? (
										<CloseButton
											size="xs"
											aria-label={m['graph.clearSearch']({}, opts)}
											onClick={() => setSearch('')}
										/>
									) : undefined
								}
								placeholder={m['graph.searchPlaceholder']({}, opts)}
								aria-label={m['graph.searchAria']({}, opts)}
								onKeyDown={(event) => {
									if (searchResults.length === 0) return
									if (event.key === 'ArrowDown') {
										event.preventDefault()
										setSearchActiveIdx((prev) => (prev + 1) % searchResults.length)
									} else if (event.key === 'ArrowUp') {
										event.preventDefault()
										setSearchActiveIdx(
											(prev) => (prev - 1 + searchResults.length) % searchResults.length,
										)
									} else if (event.key === 'Enter') {
										event.preventDefault()
										const chosen = searchResults[searchActiveIdx] ?? searchResults[0]
										if (chosen) {
											setManualSelectionKey({ kind: 'node', id: chosen.id })
											setSearch('')
										}
									} else if (event.key === 'Escape') {
										event.preventDefault()
										setSearch('')
									}
								}}
							/>
							{searchResults.length > 0 ? (
								<Paper withBorder shadow="md" className="plx-pluginGraphSearch__results">
									{searchResults.map((node, idx) => (
										<Button
											key={node.id}
											variant={idx === searchActiveIdx ? 'light' : 'subtle'}
											color={idx === searchActiveIdx ? undefined : 'gray'}
											fullWidth
											justify="space-between"
											onClick={() => {
												setManualSelectionKey({ kind: 'node', id: node.id })
												setSearch('')
											}}
										>
											<span>{node.label}</span>
											<Text component="span" size="xs" c="dimmed" truncate>
												{node.reference}
											</Text>
										</Button>
									))}
								</Paper>
							) : null}
						</Box>
						<SegmentedControl
							size="xs"
							aria-label={m['graph.dependencyGraphView']({}, { locale })}
							data={viewOptions}
							value={view}
							onChange={(value) => {
								setView(value as PluginGraphView)
								setManualSelectionKey(undefined)
							}}
						/>
						<SegmentedControl
							size="xs"
							aria-label={m['graph.dependencyModeFilter']({}, { locale })}
							data={modeOptions}
							value={mode}
							onChange={(value) => {
								setMode(value as PluginGraphModeFilter)
								setManualSelectionKey(undefined)
							}}
						/>
						<RefreshAction
							label={m['graph.refresh']({}, opts)}
							loading={graphState.isLoading}
							onClick={() => void graphState.refetch()}
						/>
					</Group>
				</Group>
			</Box>

			{graphState.error ? (
				<Alert color="yellow" icon={<IconAlertTriangle size={17} />}>
					{m['graph.refreshFailedShowingLastLoaded']({ error: graphState.error }, { locale })}
				</Alert>
			) : null}

			{model.nodes.length === 0 ? (
				<EmptyState
					title={m['graph.emptyTitle']({}, opts)}
					description={m['graph.emptyDesc']({}, opts)}
					minHeight={320}
				/>
			) : (
				<div className="plx-pluginGraphWorkspace" data-has-selection={selection ? 'true' : 'false'}>
					<Suspense
						fallback={
							<Center className="plx-pluginGraphCanvas" role="status">
								<Loader size="sm" />
							</Center>
						}
					>
						<PluginGraphRenderer
							model={model}
							selection={selection}
							onSelect={(nextSelection) =>
								setManualSelectionKey(pluginGraphSelectionKey(nextSelection))
							}
						/>
					</Suspense>
					{selection ? (
						<PluginGraphInspector
							selection={selection}
							model={model}
							onSelect={(nextSelection) =>
								setManualSelectionKey(pluginGraphSelectionKey(nextSelection))
							}
							onClose={() => setManualSelectionKey(null)}
						/>
					) : null}
				</div>
			)}
		</div>
	)
}

function PluginGraphInspector({
	selection,
	model,
	onSelect,
	onClose,
}: {
	selection: PluginGraphSelection
	model: PluginGraphVisualModel
	onSelect: (selection: PluginGraphSelection) => void
	onClose: () => void
}) {
	const locale = useOptionalAppLocale()
	const opts = { locale }

	if (selection.kind === 'edge') {
		const edge = selection.edge
		const provider = model.byId.get(edge.source)
		const consumer = model.byId.get(edge.target)
		return (
			<InspectorShell title={m['graph.dependencyEdge']({}, { locale })} onClose={onClose}>
				<InspectorRelation label={provider?.label ?? 'Unknown provider'} node={provider} />
				<Center>
					<IconArrowRight size={18} aria-label={m['graph.providerToConsumer']({}, { locale })} />
				</Center>
				<InspectorRelation label={consumer?.label ?? 'Unknown consumer'} node={consumer} />
				<Stack gap={4}>
					<Text size="xs" c="dimmed">
						{m['graph.requirement']({}, { locale })}
					</Text>
					<Text size="xs" ff="monospace" style={{ overflowWrap: 'anywhere' }}>
						{formatPluginDefinitionReference(edge.edge.requirement)}
					</Text>
				</Stack>
				<Group gap="xs">
					<Badge color={edge.mode === 'required' ? 'indigo' : 'cyan'}>
						{edge.mode === 'required'
							? m['graph.modeRequired']({}, opts)
							: m['graph.modeOptional']({}, opts)}
					</Badge>
					<Badge variant="outline" color={edge.effective ? 'blue' : 'gray'}>
						{edge.effective
							? m['graph.active']({}, { locale })
							: m['graph.declaredOnly']({}, { locale })}
					</Badge>
				</Group>
				{edge.edge.resolution.state === 'resolved' ? (
					<Text size="xs" c="dimmed">
						{m['graph.resolution']({}, { locale })}
						{resolutionLabel(edge.edge.resolution.via, locale)}
					</Text>
				) : (
					<Text size="xs" c="red">
						{m['graph.noProviderSelected']({}, { locale })}
					</Text>
				)}
			</InspectorShell>
		)
	}

	const visual = selection.node
	const dependencies = model.incomingById.get(visual.id) ?? []
	const dependents = model.outgoingById.get(visual.id) ?? []
	const status = visual.kind === 'plugin' ? pluginNodeStatus(visual, locale) : null
	const runtimeStatus = visual.kind === 'plugin' ? visual.node.status : null
	return (
		<InspectorShell title={visual.label} onClose={onClose}>
			<Text size="xs" ff="monospace" style={{ overflowWrap: 'anywhere' }}>
				{visual.reference}
			</Text>
			{visual.kind === 'plugin' ? (
				<>
					<Group gap="xs" wrap="wrap">
						<Badge color={status?.color ?? 'gray'}>{status?.label}</Badge>
						<Badge variant="outline">
							{visual.effective
								? m['graph.active']({}, { locale })
								: m['graph.declaredOnly']({}, { locale })}
						</Badge>
						<Badge variant="outline" color={runtimeStatus?.autoStart ? 'blue' : 'gray'}>
							{runtimeStatus?.autoStart
								? m['plugin.autoStart']({}, opts)
								: m['graph.onDemand']({}, { locale })}
						</Badge>
						<Badge
							variant="outline"
							color={runtimeStatus?.desiredState === 'running' ? 'teal' : 'gray'}
						>
							{runtimeStatus?.desiredState === 'running'
								? m['plugin.activation.desiredRun']({}, opts)
								: m['plugin.activation.desiredStop']({}, opts)}
						</Badge>
					</Group>
					<Text size="sm">
						{m['graph.dependenciesDependents'](
							{ count: dependencies.length, count2: dependents.length },
							{ locale },
						)}
					</Text>
					<InspectorEdgeList
						title={m['graph.dependencies2']({}, { locale })}
						edges={dependencies}
						model={model}
						onSelect={onSelect}
					/>
					<InspectorEdgeList
						title={m['graph.dependents']({}, { locale })}
						edges={dependents}
						model={model}
						onSelect={onSelect}
					/>
					{visual.node.status.issues.map((issue) => (
						<Alert key={issue.id} color="yellow" icon={<IconAlertTriangle size={15} />}>
							<Text size="xs">{issue.message}</Text>
						</Alert>
					))}
					<Group gap="xs">
						<Button
							component={RouterLinkAdapter}
							to={`/plugins/${visual.node.status.route}`}
							variant="light"
							size="xs"
							style={{ flex: 1 }}
						>
							{m['graph.openPlugin']({}, opts)}
						</Button>
						<Button
							component={RouterLinkAdapter}
							to={buildPluginLogsHref(visual.node.status.address)}
							variant="default"
							size="xs"
							leftSection={<IconTerminal2 size={14} />}
						>
							{m['graph.openLogs']({}, opts)}
						</Button>
					</Group>
				</>
			) : (
				<Alert color="gray">{m['graph.thisNodeExistsOnlyIn']({}, { locale })}</Alert>
			)}
		</InspectorShell>
	)
}

function pluginNodeStatus(
	visual: Extract<PluginGraphVisualModel['nodes'][number], { kind: 'plugin' }>,
	locale: Locale,
): { label: string; color: string } {
	const presentation = describePluginGraphNode(visual, locale)
	const color =
		presentation.state === 'running'
			? 'green'
			: presentation.state === 'attention'
				? 'yellow'
				: presentation.state === 'error' ||
					  presentation.state === 'unavailable' ||
					  presentation.state === 'missing'
					? 'red'
					: 'gray'
	return { label: presentation.stateLabel, color }
}

function resolutionLabel(
	via: 'direct' | 'provider-default' | 'dependency-override',
	locale: Locale,
): string {
	return via === 'direct'
		? m['graph.defaultInstance']({}, { locale })
		: via === 'provider-default'
			? m['plugin.deps.viaDefault']({}, { locale })
			: m['plugin.deps.viaOverride']({}, { locale })
}

function InspectorShell({
	title,
	onClose,
	children,
}: {
	title: string
	onClose: () => void
	children: React.ReactNode
}) {
	const locale = useOptionalAppLocale()
	return (
		<Paper
			component="aside"
			withBorder
			p="sm"
			className="plx-pluginGraphInspector"
			aria-label={m['graph.graphInspector']({ title }, { locale })}
		>
			<Group justify="space-between" wrap="nowrap">
				<Text fw={650}>{title}</Text>
				<ActionIcon
					variant="subtle"
					onClick={onClose}
					aria-label={m['graph.closeGraphInspector']({}, { locale })}
				>
					<IconX size={16} />
				</ActionIcon>
			</Group>
			<Stack gap="sm" mt="sm">
				{children}
			</Stack>
		</Paper>
	)
}

function InspectorRelation({
	label,
	node,
}: {
	label: string
	node?: PluginGraphVisualModel['nodes'][number]
}) {
	const locale = useOptionalAppLocale()
	return (
		<Paper p="xs" bg="var(--plx-raised)">
			<Text size="sm" fw={600}>
				{label}
			</Text>
			{node?.kind === 'plugin' ? (
				<RouterLinkAdapter
					to={`/plugins/${node.node.status.route}`}
					className="plx-pluginGraphInspector__detailLink"
				>
					{m['graph.openPlugin']({}, { locale })}
				</RouterLinkAdapter>
			) : null}
		</Paper>
	)
}

function InspectorEdgeList({
	title,
	edges,
	model,
	onSelect,
}: {
	title: string
	edges: PluginGraphVisualModel['edges']
	model: PluginGraphVisualModel
	onSelect: (selection: PluginGraphSelection) => void
}) {
	const locale = useOptionalAppLocale()
	return (
		<Stack gap={4}>
			<Text size="xs" c="dimmed" fw={600}>
				{title}
			</Text>
			{edges.length === 0 ? (
				<Text size="xs" c="dimmed">
					{m['common.none']({}, { locale })}
				</Text>
			) : (
				edges.map((edge) => {
					const provider = model.byId.get(edge.source)
					const consumer = model.byId.get(edge.target)
					return (
						<Button
							key={edge.id}
							variant="subtle"
							color="gray"
							size="compact-xs"
							justify="flex-start"
							onClick={() => onSelect({ kind: 'edge', edge })}
						>
							{provider?.label ?? 'Unknown provider'} → {consumer?.label ?? 'Unknown consumer'}
						</Button>
					)
				})
			)}
		</Stack>
	)
}
