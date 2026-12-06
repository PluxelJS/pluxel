import { m, type Locale } from '#i18n'
import {
	ActionIcon,
	Alert,
	Badge,
	Box,
	Button,
	Center,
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
	IconRefresh,
	IconSearch,
	IconTerminal2,
	IconX,
} from '@tabler/icons-react'
import { lazy, Suspense, useEffect, useMemo, useState } from 'react'
import { formatPluginDefinitionReference } from '@pluxel/core'
import { EmptyState, ErrorState } from '../../components'
import { buildPluginLogsHref } from '../../workbench/paths'
import { useOptionalAppLocale } from '../frames/AppLocaleProvider'
import { RouterLinkAdapter } from '../router/RouterLinkAdapter'
import { usePluginDependencyGraph } from '../plugins/pluginDependencyGraph'
import {
	buildPluginGraphVisualModel,
	describePluginGraphNode,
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
import { parsePluginGraphFocus } from './pluginGraphRoute'

const PluginGraphRenderer = lazy(() =>
	import('./PluginGraphRenderer').then((module) => ({ default: module.PluginGraphRenderer })),
)

function isProblemGraphNode(node: PluginGraphVisualModel['nodes'][number]): boolean {
	if (node.kind !== 'plugin') return true
	const presentation = describePluginGraphNode(node)
	return (
		presentation.state === 'attention' ||
		presentation.state === 'unavailable' ||
		presentation.state === 'missing'
	)
}

export function PluginGraphScreen({ pathname }: { pathname: string }) {
	const locale = useOptionalAppLocale()
	const opts = { locale }
	const isEn = locale === 'en'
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
	const model = useMemo<PluginGraphVisualModel | null>(() => {
		if (!baseModel || !onlyProblems) return baseModel
		const keepIds = new Set(problemNodes.map((n) => n.id))
		for (const edge of baseModel.edges) {
			if (keepIds.has(edge.source) || keepIds.has(edge.target)) {
				keepIds.add(edge.source)
				keepIds.add(edge.target)
			}
		}
		const nodes = baseModel.nodes.filter((n) => keepIds.has(n.id))
		const edges = baseModel.edges.filter((e) => keepIds.has(e.source) && keepIds.has(e.target))
		const byId = new Map(nodes.map((n) => [n.id, n]))
		const incomingById = new Map<string, PluginGraphVisualModel['edges'][number][]>()
		const outgoingById = new Map<string, PluginGraphVisualModel['edges'][number][]>()
		for (const edge of edges) {
			const incoming = incomingById.get(edge.target) ?? []
			incoming.push(edge)
			incomingById.set(edge.target, incoming)
			const outgoing = outgoingById.get(edge.source) ?? []
			outgoing.push(edge)
			outgoingById.set(edge.source, outgoing)
		}
		return {
			...baseModel,
			nodes,
			edges,
			byId,
			incomingById,
			outgoingById,
		}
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
		setManualSelectionKey(undefined)
	}, [pathname])

	useEffect(() => {
		if (rebasedSelection && rebasedSelection.manualSelectionKey !== manualSelectionKey) {
			setManualSelectionKey(rebasedSelection.manualSelectionKey)
		}
	}, [manualSelectionKey, rebasedSelection])

	useEffect(() => {
		if (!graphState.graph || !routeFocus || routeSelection) return
		const declarationModel = buildPluginGraphVisualModel(graphState.graph, 'declaration', 'all')
		if (!resolvePluginGraphFocus(declarationModel, routeFocus)) return
		if (view !== 'declaration') setView('declaration')
		if (mode !== 'all') setMode('all')
	}, [graphState.graph, mode, routeFocus, routeSelection, view])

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
				<Group justify="space-between" align="flex-start" wrap="wrap" gap="sm">
					<Stack gap={4}>
						<Group gap="xs" wrap="wrap">
							<Text fw={650}>{isEn ? 'Plugin Dependency Graph' : 'Plugin 依赖图'}</Text>
							<Badge variant="light" color="gray">
								{isEn
									? `${model.nodes.length} nodes · ${model.edges.length} edges`
									: `${model.nodes.length} 个节点 · ${model.edges.length} 条关系`}
							</Badge>
							{problemNodes.length > 0 && (
								<Button
									size="compact-xs"
									radius="xl"
									variant={onlyProblems ? 'filled' : 'light'}
									color="yellow"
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
							{graphState.isStale ? (
								<Badge variant="outline" color="yellow">
									{isEn ? 'Stale' : '数据待刷新'}
								</Badge>
							) : null}
						</Group>
						<Text size="xs" c="dimmed">
							{isEn
								? 'Edges point from provider to consumer; solid lines are required, dashed are optional.'
								: '从提供方指向使用方；必须依赖为实线，可选集成为虚线。'}
						</Text>
					</Stack>
					<Group gap="xs" wrap="wrap">
						<SegmentedControl
							size="xs"
							aria-label={isEn ? 'Dependency graph view' : '依赖图视图'}
							data={viewOptions}
							value={view}
							onChange={(value) => {
								setView(value as PluginGraphView)
								setManualSelectionKey(undefined)
							}}
						/>
						<SegmentedControl
							size="xs"
							aria-label={isEn ? 'Dependency mode filter' : '依赖关系类型筛选'}
							data={modeOptions}
							value={mode}
							onChange={(value) => {
								setMode(value as PluginGraphModeFilter)
								setManualSelectionKey(undefined)
							}}
						/>
						<Tooltip
							label={
								graphState.isLoading
									? isEn
										? 'Refreshing…'
										: '刷新中…'
									: m['graph.refresh']({}, opts)
							}
						>
							<ActionIcon
								variant="default"
								onClick={() => void graphState.refetch()}
								disabled={graphState.isLoading}
								aria-label={m['graph.refresh']({}, opts)}
							>
								{graphState.isLoading ? <Loader size={14} /> : <IconRefresh size={16} />}
							</ActionIcon>
						</Tooltip>
					</Group>
				</Group>
				<Box className="plx-pluginGraphSearch">
					<TextInput
						value={search}
						onChange={(event) => setSearch(event.currentTarget.value)}
						leftSection={<IconSearch size={15} />}
						rightSection={
							search ? (
								<ActionIcon
									size="xs"
									variant="subtle"
									aria-label={m['graph.clearSearch']({}, opts)}
									onClick={() => setSearch('')}
								>
									<IconX size={13} />
								</ActionIcon>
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
			</Box>

			{graphState.error ? (
				<Alert color="yellow" icon={<IconAlertTriangle size={17} />}>
					{isEn
						? `Refresh failed, showing last loaded snapshot: ${graphState.error}`
						: `刷新失败，当前显示上一次成功读取的数据：${graphState.error}`}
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
	const isEn = locale === 'en'

	if (selection.kind === 'edge') {
		const edge = selection.edge
		const provider = model.byId.get(edge.source)
		const consumer = model.byId.get(edge.target)
		return (
			<InspectorShell title={isEn ? 'Dependency Edge' : '依赖关系'} onClose={onClose}>
				<InspectorRelation label={provider?.label ?? 'Unknown provider'} node={provider} />
				<Center>
					<IconArrowRight
						size={18}
						aria-label={isEn ? 'provider to consumer' : 'provider 到 consumer'}
					/>
				</Center>
				<InspectorRelation label={consumer?.label ?? 'Unknown consumer'} node={consumer} />
				<Stack gap={4}>
					<Text size="xs" c="dimmed">
						{isEn ? 'Requirement' : '依赖声明'}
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
						{edge.effective ? (isEn ? 'Active' : '当前生效') : isEn ? 'Declared only' : '仅声明'}
					</Badge>
				</Group>
				{edge.edge.resolution.state === 'resolved' ? (
					<Text size="xs" c="dimmed">
						{isEn ? 'Resolution: ' : '解析方式：'}
						{resolutionLabel(edge.edge.resolution.via, locale)}
					</Text>
				) : (
					<Text size="xs" c="red">
						{isEn ? 'No provider selected' : '尚未选择 provider'}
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
								? isEn
									? 'Active'
									: '当前生效'
								: isEn
									? 'Declared only'
									: '仅声明'}
						</Badge>
						<Badge variant="outline" color={runtimeStatus?.autoStart ? 'blue' : 'gray'}>
							{runtimeStatus?.autoStart
								? m['plugin.autoStart']({}, opts)
								: isEn
									? 'On demand'
									: '按需启动'}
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
						{isEn
							? `Dependencies ${dependencies.length} · Dependents ${dependents.length}`
							: `依赖 ${dependencies.length} · 被依赖 ${dependents.length}`}
					</Text>
					<InspectorEdgeList
						title={isEn ? 'Dependencies' : '依赖'}
						edges={dependencies}
						model={model}
						onSelect={onSelect}
					/>
					<InspectorEdgeList
						title={isEn ? 'Dependents' : '被依赖'}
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
				<Alert color="gray">
					{isEn
						? 'This node exists only in the browser declaration view and is not persisted.'
						: '该节点只存在于浏览器声明视图，不会写入 catalog 或持久状态。'}
				</Alert>
			)}
		</InspectorShell>
	)
}

function pluginNodeStatus(
	visual: Extract<PluginGraphVisualModel['nodes'][number], { kind: 'plugin' }>,
	locale: Locale,
): { label: string; color: string } {
	const presentation = describePluginGraphNode(visual)
	const color =
		presentation.state === 'running'
			? 'green'
			: presentation.state === 'attention'
				? 'yellow'
				: presentation.state === 'unavailable' || presentation.state === 'missing'
					? 'red'
					: 'gray'
	if (locale === 'en') {
		const enLabel =
			presentation.state === 'running'
				? 'Running'
				: presentation.state === 'attention'
					? 'Needs attention'
					: presentation.state === 'unavailable'
						? 'Unavailable'
						: presentation.state === 'missing'
							? 'Missing'
							: 'Stopped'
		return { label: enLabel, color }
	}
	return { label: presentation.stateLabel, color }
}

function resolutionLabel(
	via: 'direct' | 'provider-default' | 'dependency-override',
	locale: Locale,
): string {
	const isEn = locale === 'en'
	return via === 'direct'
		? isEn
			? 'Default instance'
			: '默认实例'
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
	const isEn = locale === 'en'
	return (
		<Paper
			component="aside"
			withBorder
			p="sm"
			className="plx-pluginGraphInspector"
			aria-label={isEn ? `Graph inspector: ${title}` : `依赖图检查器：${title}`}
		>
			<Group justify="space-between" wrap="nowrap">
				<Text fw={650}>{title}</Text>
				<ActionIcon
					variant="subtle"
					onClick={onClose}
					aria-label={isEn ? 'Close graph inspector' : '关闭 graph inspector'}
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
