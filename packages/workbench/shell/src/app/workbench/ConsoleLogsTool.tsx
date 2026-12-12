import { m } from '#i18n/messages'
import {
	Button,
	CloseButton,
	Group,
	ScrollArea,
	Stack,
	Text,
	TextInput,
	Tooltip,
} from '@mantine/core'
import { formatPluginNodeReference, pluginNodeIndexKey, type PluginNodeAddress } from '@pluxel/core'
import { IconAlertTriangle, IconExternalLink, IconSearch } from '@tabler/icons-react'
import { useWorkbenchState } from '@worksplit/react'
import { useDeferredValue, useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { useOptionalRuntimeManagementClient, type RuntimeLogLine } from '../../runtime'
import { useOptionalAppLocale } from '../frames/AppLocaleProvider'
import { LogDetails } from '../log_viewer/LogDetails'
import {
	ALL_LOG_LEVELS,
	PROBLEM_LOG_LEVELS,
	compileLogSearch,
	createFilteredLogStore,
} from '../log_viewer/logFilter'
import { LogList } from '../log_viewer/LogList'
import { openLogsTab } from '../log_viewer/openLogs'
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
	const navigation = useOptionalWorkspaceNavigation()
	const { overview } = usePluginOverview()
	const ownerKey = activeOwner ? formatPluginNodeReference(activeOwner) : '__global__'

	const [problemsOnly, setProblemsOnly] = useState(false)
	const [follow, setFollow] = useState(true)
	const [query, setQuery] = useState('')
	const [selected, setSelected] = useState<RuntimeLogLine | null>(null)
	const deferredQuery = useDeferredValue(query)

	// Switching plugins resets per-plugin ephemeral state while keeping the problems filter sticky.
	useEffect(() => {
		setSelected(null)
		setQuery('')
		setFollow(true)
	}, [ownerKey])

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
		filter: activeOwner ? { plugin: activeOwner } : {},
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

	const openAllLogs = () => {
		if (!navigation) return
		openLogsTab(navigation, {
			problemsOnly,
			query,
			locale,
		})
	}

	const openScopedLogs = () => {
		if (!navigation) return
		openLogsTab(navigation, {
			plugin: activeOwner,
			pluginLabel: activeOwnerLabel ?? undefined,
			problemsOnly,
			query,
			locale,
		})
	}

	const scopeTagLabel = activeOwnerLabel ?? m['logs.globalLive']({}, opts)
	const scopeTagTooltip = activeOwnerLabel
		? m['logs.openPluginLogsTabHint']({ label: activeOwnerLabel }, opts)
		: m['logs.openAllLogsTabHint']({}, opts)
	const statusDotColor = error
		? 'var(--mantine-color-red-6)'
		: status === 'loading'
			? 'var(--mantine-color-yellow-6)'
			: follow
				? 'var(--mantine-color-teal-6)'
				: 'var(--mantine-color-dimmed)'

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
				py={5}
				wrap="wrap"
				style={{
					flexShrink: 0,
					borderBottom: '1px solid var(--plx-border)',
					background: 'var(--plx-raised)',
				}}
			>
				<Tooltip label={scopeTagTooltip} openDelay={300} disabled={!navigation}>
					<Button
						size="compact-xs"
						radius="xl"
						variant={activeOwner ? 'light' : 'default'}
						color={error ? 'red' : activeOwner ? 'brand' : 'gray'}
						disabled={!navigation}
						onClick={openScopedLogs}
						leftSection={
							<span
								aria-hidden
								style={{
									width: 7,
									height: 7,
									borderRadius: 999,
									background: statusDotColor,
									display: 'inline-block',
									flexShrink: 0,
								}}
							/>
						}
						styles={{
							root: { maxWidth: 240 },
							label: { overflow: 'hidden', textOverflow: 'ellipsis' },
						}}
					>
						{scopeTagLabel}
					</Button>
				</Tooltip>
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
					w={220}
					value={query}
					onChange={(event) => setQuery(event.currentTarget.value)}
					placeholder={m['logs.filterConsole']({}, opts)}
					leftSection={<IconSearch size={12} />}
					rightSection={
						query ? (
							<CloseButton
								size="xs"
								aria-label={m['common.clear']({}, opts)}
								onClick={() => setQuery('')}
							/>
						) : undefined
					}
				/>
				<Group gap={6} ml="auto" wrap="nowrap">
					<Button
						size="compact-xs"
						variant="subtle"
						color="gray"
						onClick={() => {
							setSelected(null)
							clear()
						}}
					>
						{m['common.clear']({}, opts)}
					</Button>
					{navigation && (
						<Tooltip label={m['logs.openAllLogsTabHint']({}, opts)} openDelay={300}>
							<Button
								size="compact-xs"
								variant="default"
								leftSection={<IconExternalLink size={12} />}
								onClick={openAllLogs}
							>
								{m['logs.allLogs']({}, opts)}
							</Button>
						</Tooltip>
					)}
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
						showName={!activeOwner}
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
							showName={!activeOwner}
							showCategory={false}
							compact
						/>
					</ScrollArea>
				)}
			</div>
		</Stack>
	)
}
