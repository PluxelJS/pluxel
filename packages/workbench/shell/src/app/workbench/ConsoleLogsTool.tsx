import { m } from '#i18n'
import {
	ActionIcon,
	Button,
	Group,
	ScrollArea,
	SegmentedControl,
	Stack,
	Text,
	TextInput,
	Tooltip,
} from '@mantine/core'
import {
	formatPluginNodeReference,
	formatPluginNodeRoute,
	pluginNodeIndexKey,
	type PluginNodeAddress,
} from '@pluxel/core'
import {
	IconAlertTriangle,
	IconChevronDown,
	IconExternalLink,
	IconPlayerPause,
	IconPlayerPlay,
	IconSearch,
	IconTrash,
	IconX,
} from '@tabler/icons-react'
import { useWorkbenchState } from '@worksplit/react'
import { useDeferredValue, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { useOptionalRuntimeManagementClient, type RuntimeLogLine } from '../../runtime'
import { buildLogsHref } from '../router/logsSearch'
import { useOptionalAppLocale } from '../frames/AppLocaleProvider'
import { LogDetails } from '../log_viewer/LogDetails'
import {
	ALL_LOG_LEVELS,
	PROBLEM_LOG_LEVELS,
	compileLogSearch,
	createFilteredLogStore,
} from '../log_viewer/logFilter'
import { LogList } from '../log_viewer/LogList'
import { useLogStream } from '../log_viewer/useLogStream'
import { usePluginOverview } from '../plugins/pluginOverview'
import { useOptionalWorkspaceNavigation } from './context'
import { useWorkspaceSession } from './workspaceContext'

export function ConsoleLogsTool() {
	const client = useOptionalRuntimeManagementClient()
	const session = useWorkspaceSession()
	useSyncExternalStore(session.subscribeContentState, session.getContentRevision)
	const activeId = useWorkbenchState(session.workbench, (state) => state.activeDocumentId)
	const visible = useWorkbenchState(session.workbench, () => session.isToolVisible('console-logs'))
	if (!client || !visible) return null
	const activeOwner = activeId ? session.documents.get(activeId)?.plugin : undefined
	return <ConsoleLogsDrawerBody activeOwner={activeOwner} />
}

function ConsoleLogsDrawerBody({ activeOwner }: { activeOwner?: PluginNodeAddress }) {
	const locale = useOptionalAppLocale()
	const opts = { locale }
	const session = useWorkspaceSession()
	const navigation = useOptionalWorkspaceNavigation()
	const { overview } = usePluginOverview()
	const scopeRequest = useSyncExternalStore(
		session.subscribeContentState,
		session.getConsoleScopeRequest,
	)
	const [scopeMode, setScopeMode] = useState<'all' | 'plugin'>(() => scopeRequest?.scope ?? 'all')
	const lastHandledNonceRef = useRef(scopeRequest?.nonce ?? 0)
	useEffect(() => {
		if (!scopeRequest || scopeRequest.nonce === lastHandledNonceRef.current) return
		lastHandledNonceRef.current = scopeRequest.nonce
		setScopeMode(scopeRequest.scope)
	}, [scopeRequest])
	const effectiveOwner = scopeMode === 'plugin' && activeOwner ? activeOwner : undefined
	const [problemsOnly, setProblemsOnly] = useState(false)
	const [follow, setFollow] = useState(true)
	const [query, setQuery] = useState('')
	const [selected, setSelected] = useState<RuntimeLogLine | null>(null)
	const deferredQuery = useDeferredValue(query)

	const activeOwnerLabel = useMemo(() => {
		if (!activeOwner) return null
		const key = pluginNodeIndexKey(activeOwner)
		const match = overview?.status.statuses.find(
			(entry) => pluginNodeIndexKey(entry.address) === key,
		)
		return match?.label ?? activeOwner.definition.exportName
	}, [activeOwner, overview?.status.statuses])

	const { store, status, error, clear, retry } = useLogStream({
		streamId: 'default',
		filter: effectiveOwner ? { plugin: effectiveOwner } : {},
		capacity: 2000,
		historyLimit: 300,
	})
	const version = useSyncExternalStore(store.subscribe, store.getVersion, store.getVersion)
	const compiledSearch = useMemo(
		() => compileLogSearch(deferredQuery, { regex: false, caseSensitive: false }),
		[deferredQuery],
	)
	const levels = problemsOnly ? PROBLEM_LOG_LEVELS : ALL_LOG_LEVELS
	const filteredView = useMemo(
		() => createFilteredLogStore(store, levels, compiledSearch),
		// eslint-disable-next-line react-hooks/exhaustive-deps -- version tracks ring buffer writes
		[store, version, levels, compiledSearch],
	)
	const counts = store.getLevelCounts?.() ?? { error: 0, warning: 0, info: 0, debug: 0 }
	const problemCount = counts.error + counts.warning

	const openFullLogs = () => {
		if (!navigation) return
		const path = buildLogsHref({
			plugin: effectiveOwner ? formatPluginNodeReference(effectiveOwner) : undefined,
			level: problemsOnly ? 'problems' : undefined,
			q: query.trim() || undefined,
		})
		navigation.openTab({
			path,
			title: effectiveOwner
				? m['plugin.logsTabTitle'](
						{ label: activeOwnerLabel ?? formatPluginNodeRoute(effectiveOwner) },
						opts,
					)
				: m['nav.pages.logs']({}, opts),
		})
	}

	const pluginScopeLabel = activeOwnerLabel
		? m['logs.plugin']({ activeOwnerLabel }, { locale })
		: m['logs.policyPluginHeading']({}, { locale })

	return (
		<Stack
			gap={0}
			h="100%"
			style={{
				minHeight: 0,
				minWidth: 0,
				overflow: 'hidden',
				background: 'var(--mantine-color-body)',
			}}
		>
			<Group
				gap="xs"
				px="xs"
				py={4}
				wrap="wrap"
				style={{
					flexShrink: 0,
					borderBottom: '1px solid var(--plx-border)',
					background: 'var(--plx-raised)',
				}}
			>
				<SegmentedControl
					size="xs"
					value={effectiveOwner ? 'plugin' : 'all'}
					onChange={(value) => setScopeMode(value === 'plugin' ? 'plugin' : 'all')}
					data={[
						{ value: 'all', label: m['logs.allLogs2']({}, { locale }) },
						{
							value: 'plugin',
							label: pluginScopeLabel,
							disabled: !activeOwner,
						},
					]}
				/>
				<Button
					size="compact-xs"
					radius="xl"
					variant={problemsOnly ? 'filled' : 'subtle'}
					color={problemsOnly ? 'red' : problemCount > 0 ? 'yellow' : 'gray'}
					leftSection={<IconAlertTriangle size={12} />}
					aria-pressed={problemsOnly}
					onClick={() => setProblemsOnly((value) => !value)}
				>
					{m['logs.onlyProblems']({}, opts)}
					{problemCount > 0 ? ` (${problemCount})` : ''}
				</Button>
				<TextInput
					size="xs"
					w={200}
					value={query}
					onChange={(event) => setQuery(event.currentTarget.value)}
					placeholder={m['logs.filterConsole']({}, { locale })}
					leftSection={<IconSearch size={12} />}
					rightSection={
						query ? (
							<button
								type="button"
								className="plx-inputClear"
								aria-label={m['common.clear']({}, opts)}
								onClick={() => setQuery('')}
							>
								<IconX size={12} />
							</button>
						) : undefined
					}
				/>
				<Text size="xs" c={error ? 'red' : 'dimmed'}>
					{status === 'loading'
						? m['logs.statusLoading']({}, opts)
						: follow
							? m['logs.statusLive']({}, opts)
							: m['logs.statusPaused']({}, opts)}{' '}
					· {filteredView.store.length}
				</Text>
				<Group gap={4} ml="auto" wrap="nowrap">
					<Tooltip
						label={follow ? m['logs.pauseFollow']({}, opts) : m['logs.resumeFollow']({}, opts)}
					>
						<ActionIcon
							size="sm"
							variant={follow ? 'subtle' : 'light'}
							color={follow ? 'gray' : 'blue'}
							aria-label={
								follow ? m['logs.pauseFollow']({}, opts) : m['logs.resumeFollow']({}, opts)
							}
							onClick={() => setFollow((value) => !value)}
						>
							{follow ? <IconPlayerPause size={14} /> : <IconPlayerPlay size={14} />}
						</ActionIcon>
					</Tooltip>
					<Tooltip label={m['logs.clearDisplay']({}, opts)}>
						<ActionIcon
							size="sm"
							variant="subtle"
							color="gray"
							aria-label={m['logs.clearDisplay']({}, opts)}
							onClick={() => {
								setSelected(null)
								clear()
							}}
						>
							<IconTrash size={14} />
						</ActionIcon>
					</Tooltip>
					{navigation && (
						<Tooltip label={m['logs.openInFullTab']({}, { locale })}>
							<ActionIcon
								size="sm"
								variant="subtle"
								color="gray"
								aria-label={m['logs.openInFullTab']({}, { locale })}
								onClick={openFullLogs}
							>
								<IconExternalLink size={14} />
							</ActionIcon>
						</Tooltip>
					)}
					<Tooltip label={m['layout.collapseBottomPanel']({}, opts)}>
						<ActionIcon
							size="sm"
							variant="subtle"
							color="gray"
							aria-label={m['layout.collapseBottomPanel']({}, opts)}
							onClick={() =>
								void session.toggleBorder('bottom').catch((cause: unknown) => session.report(cause))
							}
						>
							<IconChevronDown size={14} />
						</ActionIcon>
					</Tooltip>
				</Group>
			</Group>
			{error && (
				<Group px="xs" py={4} gap="xs" style={{ flexShrink: 0 }}>
					<Text size="xs" c="red">
						{error}
					</Text>
					<Button size="compact-xs" variant="default" onClick={retry}>
						{m['common.retry']({}, opts)}
					</Button>
				</Group>
			)}
			<div style={{ display: 'flex', flex: 1, minHeight: 0, minWidth: 0, overflow: 'hidden' }}>
				<div
					style={{
						flex: 1,
						minHeight: 0,
						minWidth: 0,
						overflow: 'hidden',
						position: 'relative',
						display: 'flex',
						flexDirection: 'column',
					}}
				>
					<LogList
						store={filteredView.store}
						selected={selected ?? undefined}
						onSelect={(line) =>
							setSelected((prev) =>
								prev?.seq === line.seq && prev?.epoch === line.epoch ? null : line,
							)
						}
						follow={follow}
						onFollowChange={setFollow}
						showName={!effectiveOwner}
						showCategory={false}
						ansi
						highlight={compiledSearch.highlight}
						emptyMessage={
							(problemsOnly || compiledSearch.active) && store.length > 0
								? m['logs.emptyFiltered']({}, opts)
								: m['logs.empty']({}, opts)
						}
					/>
				</div>
				{selected && (
					<ScrollArea
						h="100%"
						p="xs"
						type="auto"
						style={{
							width: 'min(420px, 46%)',
							flexShrink: 0,
							borderInlineStart: '1px solid var(--plx-border)',
							background: 'var(--plx-raised)',
						}}
					>
						<LogDetails
							line={selected}
							onClose={() => setSelected(null)}
							showName={!effectiveOwner}
							showCategory={false}
							compact
						/>
					</ScrollArea>
				)}
			</div>
		</Stack>
	)
}
