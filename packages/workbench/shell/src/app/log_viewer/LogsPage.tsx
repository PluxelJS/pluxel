import { m } from '#i18n'
import {
	ActionIcon,
	Anchor,
	Box,
	Button,
	Checkbox,
	CopyButton,
	Group,
	Menu,
	Stack,
	Text,
	TextInput,
	Tooltip,
} from '@mantine/core'
import { parsePluginNodeReference, pluginNodeAddressEqual } from '@pluxel/core'
import { OUTBOUND_HTTP_LOG_STREAM_ID } from '@pluxel/core/logging/protocol'
import {
	IconAlertCircle,
	IconAlertTriangle,
	IconBug,
	IconCheck,
	IconCopy,
	IconDownload,
	IconFilterOff,
	IconInfoCircle,
	IconLetterCase,
	IconRegex,
	IconSearch,
	IconTextWrap,
	IconX,
} from '@tabler/icons-react'
import { useDeferredValue, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { RuntimeLogLine } from '../../runtime'
import { useOptionalAppLocale } from '../frames/AppLocaleProvider'
import { buildOutboundHttpActivityHref, buildOutboundHttpNodeHref } from '../outbound-http/paths'
import { usePluginOverview } from '../plugins/pluginOverview'
import { buildLogsHref, type LogsSearch } from '../router/logsSearch'
import { RouterLinkAdapter } from '../router/RouterLinkAdapter'
import { useWorkbenchNavigation } from '../workbench/context'
import { isActiveHotkeyScope } from '../workbench/hotkeyScope'
import { LogDetails } from './LogDetails'
import {
	ALL_LOG_LEVELS,
	PROBLEM_LOG_LEVELS,
	compileLogSearch,
	createFilteredLogStore,
	formatStoreLogsForExport,
	hasLevelFilter,
	isProblemsOnlyFilter,
	type LogLevelFilterState,
} from './logFilter'
import { LogFilters } from './LogFilters'
import { LogList } from './LogList'
import { LogPolicyPopover } from './LogPolicyPopover'
import type { LogLevelBucket } from './logStreamStore'
import { useLogStream } from './useLogStream'

function isEditableTarget(target: EventTarget | null): boolean {
	if (!(target instanceof HTMLElement)) return false
	if (target.isContentEditable) return true
	const tag = target.tagName
	return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT'
}

/** URL changes remount only the reader, keeping navigation inside the active document. */
export function LogsPage({ search }: { search: LogsSearch }) {
	return <LogDocument key={buildLogsHref(search)} search={search} />
}

function LogDocument({ search }: { search: LogsSearch }) {
	const locale = useOptionalAppLocale()
	const opts = { locale }
	const navigation = useWorkbenchNavigation()
	const owner = useMemo(
		() => (search.plugin ? parsePluginNodeReference(search.plugin) : undefined),
		[search.plugin],
	)
	const { overview } = usePluginOverview()
	const outboundHttp = search.stream === OUTBOUND_HTTP_LOG_STREAM_ID
	const showStreamFilter = search.stream !== undefined && (!outboundHttp || owner !== undefined)
	const label = owner
		? (overview?.status.statuses.find((entry) => pluginNodeAddressEqual(entry.address, owner))
				?.label ?? search.plugin)
		: outboundHttp
			? m['logs.outboundLogs']({}, opts)
			: m['logs.allLogs']({}, opts)

	const { store, status, error, meta, clear, retry } = useLogStream({
		streamId: search.stream ?? 'default',
		filter: {
			plugin: owner,
			context: search.context,
			displayName: search.displayName,
			category: search.category,
		},
		capacity: 50_000,
		historyLimit: 1500,
	})
	const version = useSyncExternalStore(store.subscribe, store.getVersion, store.getVersion)
	const [follow, setFollow] = useState(true)
	const [pausedVersion, setPausedVersion] = useState(version)
	const [selected, setSelected] = useState<RuntimeLogLine>()
	useEffect(() => setSelected(undefined), [meta?.bootId, meta?.epoch])
	const [showName, setShowName] = useState(!owner)
	const [showCategory, setShowCategory] = useState(false)
	const [ansi, setAnsi] = useState(true)
	const [wrap, setWrap] = useState(false)

	// Client-side level filter + search
	const [levels, setLevels] = useState<LogLevelFilterState>(() =>
		search.level === 'problems' ? PROBLEM_LOG_LEVELS : ALL_LOG_LEVELS,
	)
	const [query, setQuery] = useState(() => search.q ?? '')
	const deferredQuery = useDeferredValue(query)
	const [regex, setRegex] = useState(false)
	const [caseSensitive, setCaseSensitive] = useState(false)
	const searchInputRef = useRef<HTMLInputElement>(null)
	const rootRef = useRef<HTMLDivElement>(null)

	const compiledSearch = useMemo(
		() => compileLogSearch(deferredQuery, { regex, caseSensitive }),
		[deferredQuery, regex, caseSensitive],
	)
	const filteredView = useMemo(
		() => createFilteredLogStore(store, levels, compiledSearch),
		// eslint-disable-next-line react-hooks/exhaustive-deps -- version tracks in-place ring buffer mutations
		[store, version, levels, compiledSearch],
	)
	const levelCounts = useMemo(
		() => store.getLevelCounts?.() ?? { error: 0, warning: 0, info: 0, debug: 0 },
		// eslint-disable-next-line react-hooks/exhaustive-deps -- version tracks in-place ring buffer mutations
		[store, version],
	)
	const localFilterActive =
		hasLevelFilter(levels) || (compiledSearch.active && !compiledSearch.error)
	const problemsOnly = isProblemsOnlyFilter(levels)

	const changeFollow = (value: boolean) => {
		setFollow(value)
		setPausedVersion(version)
	}
	const apply = (next: LogsSearch) => navigation.navigate(buildLogsHref(next))

	const toggleLevel = (bucket: LogLevelBucket) => {
		setLevels((current) => {
			const next = { ...current, [bucket]: !current[bucket] }
			// If all turned off, restore all enabled so the user never traps themselves in an empty view.
			if (!next.error && !next.warning && !next.info && !next.debug) return ALL_LOG_LEVELS
			return next
		})
	}

	const resetLocalFilters = () => {
		setLevels(ALL_LOG_LEVELS)
		setQuery('')
	}

	const handleExport = () => {
		const content = formatStoreLogsForExport(filteredView.store, { showName, showCategory })
		if (!content || typeof URL === 'undefined' || typeof Blob === 'undefined') return
		const blob = new Blob([content], { type: 'text/plain;charset=utf-8' })
		const url = URL.createObjectURL(blob)
		const anchor = document.createElement('a')
		const stamp = new Date().toISOString().replaceAll(/[:.]/g, '-')
		anchor.href = url
		anchor.download = `pluxel-logs-${stamp}.log`
		anchor.click()
		URL.revokeObjectURL(url)
	}

	// Document-scoped keyboard shortcuts: `/` focuses search, `Space` toggles follow, `Escape` clears search/details.
	useEffect(() => {
		const onKeyDown = (event: KeyboardEvent) => {
			const root = rootRef.current
			if (!root || !isActiveHotkeyScope(root, event.target)) return
			const target = event.target
			if (
				event.key === '/' &&
				!event.ctrlKey &&
				!event.metaKey &&
				!event.altKey &&
				!isEditableTarget(target)
			) {
				event.preventDefault()
				searchInputRef.current?.focus()
				searchInputRef.current?.select()
				return
			}
			if (
				event.key === ' ' &&
				!isEditableTarget(target) &&
				target instanceof Node &&
				root.contains(target)
			) {
				if (target instanceof HTMLButtonElement || target instanceof HTMLAnchorElement) return
				event.preventDefault()
				setFollow((current) => {
					setPausedVersion(version)
					return !current
				})
				return
			}
			if (event.key === 'Escape') {
				if (document.activeElement === searchInputRef.current && query) {
					event.preventDefault()
					setQuery('')
					return
				}
				if (selected) {
					event.preventDefault()
					setSelected(undefined)
				}
			}
		}
		window.addEventListener('keydown', onKeyDown)
		return () => window.removeEventListener('keydown', onKeyDown)
	}, [query, selected, version])

	const statusText =
		status === 'loading'
			? m['logs.statusLoading']({}, opts)
			: status === 'error'
				? m['logs.statusError']({}, opts)
				: follow
					? m['logs.statusLive']({}, opts)
					: m['logs.statusPaused']({}, opts)
	const countText = filteredView.filtered
		? m['logs.filteredCount'](
				{
					shown: filteredView.store.length.toLocaleString(locale),
					total: store.length.toLocaleString(locale),
				},
				opts,
			)
		: m['logs.count']({ count: store.length.toLocaleString(locale) }, opts)

	const levelButtons: ReadonlyArray<{
		bucket: LogLevelBucket
		label: string
		count: number
		color: string
		icon: typeof IconAlertCircle
	}> = [
		{
			bucket: 'error',
			label: m['logs.levelError']({}, opts),
			count: levelCounts.error,
			color: 'red',
			icon: IconAlertCircle,
		},
		{
			bucket: 'warning',
			label: m['logs.levelWarn']({}, opts),
			count: levelCounts.warning,
			color: 'yellow',
			icon: IconAlertTriangle,
		},
		{
			bucket: 'info',
			label: m['logs.levelInfo']({}, opts),
			count: levelCounts.info,
			color: 'blue',
			icon: IconInfoCircle,
		},
		{
			bucket: 'debug',
			label: m['logs.levelDebug']({}, opts),
			count: levelCounts.debug,
			color: 'gray',
			icon: IconBug,
		},
	]

	return (
		<Stack
			ref={rootRef}
			data-plx-hotkey-scope="logs-page"
			gap={0}
			h="100%"
			style={{ minHeight: 0, minWidth: 0 }}
		>
			<Group gap="xs" p="xs" wrap="wrap" style={{ borderBottom: '1px solid var(--plx-border)' }}>
				<Text size="sm" fw={600} title={search.plugin} truncate style={{ maxWidth: '100%' }}>
					{label}
				</Text>
				{owner && !outboundHttp && <LogPolicyPopover owner={owner} />}
				<Text size="xs" c={error ? 'red' : 'dimmed'} role="status">
					{statusText} · {countText}
				</Text>
				<Group gap="xs" wrap="wrap" ml="auto">
					{outboundHttp && (
						<>
							{owner && (
								<Anchor
									component={RouterLinkAdapter}
									to={buildOutboundHttpNodeHref(owner)}
									size="xs"
								>
									{m['logs.outboundSettings']({}, opts)}
								</Anchor>
							)}
							<Anchor
								component={RouterLinkAdapter}
								to={buildOutboundHttpActivityHref(owner)}
								size="xs"
							>
								{m['logs.outboundOverview']({}, opts)}
							</Anchor>
						</>
					)}
					<Button
						size="compact-xs"
						variant={follow ? 'default' : 'light'}
						onClick={() => changeFollow(!follow)}
					>
						{follow
							? m['logs.pauseFollow']({}, opts)
							: version !== pausedVersion
								? m['logs.resumeFollowNew']({}, opts)
								: m['logs.resumeFollow']({}, opts)}
					</Button>
					<LogFilters search={search} onApply={apply} />
					<Tooltip label={m['logs.wordWrap']({}, opts)}>
						<ActionIcon
							size="sm"
							variant={wrap ? 'light' : 'default'}
							aria-label={m['logs.wordWrap']({}, opts)}
							aria-pressed={wrap}
							onClick={() => setWrap((current) => !current)}
						>
							<IconTextWrap size={14} />
						</ActionIcon>
					</Tooltip>
					<Menu closeOnItemClick={false} position="bottom-end">
						<Menu.Target>
							<Button size="compact-xs" variant="default">
								{m['logs.display']({}, opts)}
							</Button>
						</Menu.Target>
						<Menu.Dropdown>
							{[
								{
									key: 'name',
									label: m['logs.showName']({}, opts),
									value: showName,
									set: setShowName,
								},
								{
									key: 'category',
									label: m['logs.showCategory']({}, opts),
									value: showCategory,
									set: setShowCategory,
								},
								{ key: 'ansi', label: m['logs.ansiColors']({}, opts), value: ansi, set: setAnsi },
								{ key: 'wrap', label: m['logs.wordWrap']({}, opts), value: wrap, set: setWrap },
							].map((option) => (
								<Menu.Item
									key={option.key}
									onClick={() => option.set(!option.value)}
									leftSection={<Checkbox.Indicator checked={option.value} />}
								>
									{option.label}
								</Menu.Item>
							))}
						</Menu.Dropdown>
					</Menu>
					<CopyButton
						value={
							filteredView.store.length > 0
								? formatStoreLogsForExport(filteredView.store, { showName, showCategory })
								: ''
						}
					>
						{({ copied, copy }) => (
							<Tooltip
								label={
									copied
										? m['logs.copiedVisible']({ count: filteredView.store.length }, opts)
										: m['logs.copyVisible']({}, opts)
								}
							>
								<ActionIcon
									size="sm"
									variant="default"
									disabled={filteredView.store.length === 0}
									aria-label={m['logs.copyVisible']({}, opts)}
									onClick={copy}
								>
									{copied ? <IconCheck size={14} /> : <IconCopy size={14} />}
								</ActionIcon>
							</Tooltip>
						)}
					</CopyButton>
					<Tooltip label={m['logs.exportVisible']({}, opts)}>
						<ActionIcon
							size="sm"
							variant="default"
							disabled={filteredView.store.length === 0}
							aria-label={m['logs.exportVisible']({}, opts)}
							onClick={handleExport}
						>
							<IconDownload size={14} />
						</ActionIcon>
					</Tooltip>
					<Button
						size="compact-xs"
						variant="subtle"
						onClick={() => {
							clear()
							setSelected(undefined)
							setPausedVersion(store.getVersion())
						}}
					>
						{m['logs.clearDisplay']({}, opts)}
					</Button>
				</Group>
			</Group>

			{/* Pragmatic client-side level filter & local search toolbar */}
			<Group
				gap="xs"
				px="xs"
				py={6}
				wrap="wrap"
				align="center"
				style={{
					borderBottom: '1px solid var(--plx-border)',
					background: 'var(--plx-raised)',
				}}
			>
				<Group gap={4} wrap="wrap" role="group" aria-label={m['logs.levelFilterAria']({}, opts)}>
					{levelButtons.map(({ bucket, label: levelLabel, count, color, icon: Icon }) => {
						const active = levels[bucket]
						return (
							<Button
								key={bucket}
								size="compact-xs"
								radius="xl"
								variant={active ? 'light' : 'subtle'}
								color={active ? color : 'gray'}
								aria-pressed={active}
								leftSection={<Icon size={12} />}
								onClick={() => toggleLevel(bucket)}
								styles={{
									root: {
										opacity: active ? 1 : 0.52,
										fontVariantNumeric: 'tabular-nums',
									},
								}}
							>
								{levelLabel} {count}
							</Button>
						)
					})}
					<Button
						size="compact-xs"
						radius="xl"
						variant={problemsOnly ? 'filled' : 'subtle'}
						color={problemsOnly ? 'red' : 'gray'}
						aria-pressed={problemsOnly}
						onClick={() => setLevels(problemsOnly ? ALL_LOG_LEVELS : PROBLEM_LOG_LEVELS)}
					>
						{m['logs.onlyProblems']({}, opts)}
					</Button>
				</Group>

				<Group gap={6} ml="auto" style={{ flex: '1 1 220px', maxWidth: 420, minWidth: 160 }}>
					<TextInput
						ref={searchInputRef}
						size="xs"
						value={query}
						onChange={(event) => setQuery(event.currentTarget.value)}
						placeholder={m['logs.searchPlaceholder']({}, opts)}
						aria-label={m['logs.searchAriaLabel']({}, opts)}
						error={compiledSearch.error ? m['logs.invalidRegex']({}, opts) : undefined}
						leftSection={<IconSearch size={13} />}
						rightSectionWidth={query ? 72 : 50}
						rightSection={
							<Group gap={2} wrap="nowrap">
								{query && (
									<ActionIcon
										size="xs"
										variant="subtle"
										aria-label={m['common.clear']({}, opts)}
										onClick={() => setQuery('')}
									>
										<IconX size={12} />
									</ActionIcon>
								)}
								<Tooltip label={m['logs.caseToggle']({}, opts)}>
									<ActionIcon
										size="xs"
										variant={caseSensitive ? 'light' : 'subtle'}
										aria-label={m['logs.caseToggle']({}, opts)}
										aria-pressed={caseSensitive}
										onClick={() => setCaseSensitive((current) => !current)}
									>
										<IconLetterCase size={13} />
									</ActionIcon>
								</Tooltip>
								<Tooltip label={m['logs.regexToggle']({}, opts)}>
									<ActionIcon
										size="xs"
										variant={regex ? 'light' : 'subtle'}
										aria-label={m['logs.regexToggle']({}, opts)}
										aria-pressed={regex}
										onClick={() => setRegex((current) => !current)}
									>
										<IconRegex size={13} />
									</ActionIcon>
								</Tooltip>
							</Group>
						}
						style={{ flex: 1, minWidth: 0 }}
					/>
					{localFilterActive && (
						<Tooltip label={m['logs.resetLocalFilters']({}, opts)}>
							<ActionIcon
								size="sm"
								variant="subtle"
								aria-label={m['logs.resetLocalFilters']({}, opts)}
								onClick={resetLocalFilters}
							>
								<IconFilterOff size={14} />
							</ActionIcon>
						</Tooltip>
					)}
				</Group>
			</Group>

			{(owner || showStreamFilter || search.context || search.category || search.displayName) && (
				<Group
					gap={6}
					px="xs"
					py={5}
					wrap="wrap"
					align="center"
					style={{ borderBottom: '1px solid var(--plx-border)' }}
				>
					{owner && (
						<Button
							size="compact-xs"
							variant="light"
							rightSection={<IconX size={11} aria-hidden />}
							onClick={() => apply({ ...search, plugin: undefined })}
						>
							{m['logs.clearPluginFilter']({}, opts)}
						</Button>
					)}
					{showStreamFilter && (
						<Button
							size="compact-xs"
							variant="default"
							rightSection={<IconX size={11} aria-hidden />}
							onClick={() => apply({ ...search, stream: undefined })}
						>
							{outboundHttp
								? m['logs.outboundLogs']({}, opts)
								: m['logs.activeStream']({ stream: search.stream ?? '' }, opts)}
						</Button>
					)}
					{search.displayName && (
						<Button
							size="compact-xs"
							variant="default"
							rightSection={<IconX size={11} aria-hidden />}
							onClick={() => apply({ ...search, displayName: undefined })}
						>
							{m['logs.activeName']({ name: search.displayName }, opts)}
						</Button>
					)}
					{search.context && (
						<Button
							size="compact-xs"
							variant="default"
							rightSection={<IconX size={11} aria-hidden />}
							onClick={() => apply({ ...search, context: undefined })}
						>
							{m['logs.activeContext']({ context: search.context }, opts)}
						</Button>
					)}
					{search.category && (
						<Button
							size="compact-xs"
							variant="default"
							rightSection={<IconX size={11} aria-hidden />}
							onClick={() => apply({ ...search, category: undefined })}
						>
							{m['logs.activeCategory']({ category: search.category }, opts)}
						</Button>
					)}
				</Group>
			)}
			{error && (
				<Group p="xs">
					<Text size="sm" c="red" role="alert" style={{ overflowWrap: 'anywhere', minWidth: 0 }}>
						{error}
					</Text>
					<Button size="compact-xs" variant="default" onClick={retry}>
						{m['common.retry']({}, opts)}
					</Button>
				</Group>
			)}
			<LogList
				store={filteredView.store}
				selected={selected}
				onSelect={(line) =>
					setSelected((current) =>
						current?.streamId === line.streamId &&
						current?.epoch === line.epoch &&
						current?.seq === line.seq
							? undefined
							: line,
					)
				}
				follow={follow}
				onFollowChange={changeFollow}
				showName={showName}
				showCategory={showCategory}
				ansi={ansi}
				wrap={wrap}
				highlight={compiledSearch.highlight}
				emptyMessage={
					localFilterActive && store.length > 0
						? m['logs.emptyFiltered']({}, opts)
						: m['logs.empty']({}, opts)
				}
			/>
			{selected && (
				<Box
					p="sm"
					style={{
						flex: '0 1 auto',
						minHeight: 0,
						maxHeight: '45%',
						overflow: 'auto',
						borderTop: '1px solid var(--plx-border)',
						background: 'var(--mantine-color-body)',
					}}
				>
					<LogDetails
						line={selected}
						onClose={() => setSelected(undefined)}
						showName={showName}
						showCategory={showCategory}
						onFilter={(patch) => apply({ ...search, ...patch })}
					/>
				</Box>
			)}
		</Stack>
	)
}
