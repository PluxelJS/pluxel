import { m } from '#i18n/messages'
import {
	ActionIcon,
	Alert,
	Button,
	CloseButton,
	Group,
	Modal,
	ScrollArea,
	SegmentedControl,
	Stack,
	Text,
	TextInput,
	Tooltip,
} from '@mantine/core'
import {
	IconArrowUpRight,
	IconChevronRight,
	IconPrompt,
	IconExternalLink,
	IconPlayerPlay,
	IconPlugConnected,
	IconPuzzle,
	IconRotateClockwise,
	IconSearch,
	IconTerminal2,
} from '@tabler/icons-react'
import { QueryClientContext } from '@tanstack/react-query'
import { useWorkbenchState } from '@worksplit/react'
import {
	Fragment,
	useContext,
	useDeferredValue,
	useEffect,
	useMemo,
	useRef,
	useState,
	type ReactNode,
} from 'react'
import { formatPluginNodeRoute } from '@pluxel/core'
import type { PluginStatusSnapshot } from '@pluxel/services/management/client'
import type { WorkbenchEntryLink } from '@pluxel/workbench'
import { readWorkbenchEntryLink } from '@pluxel/workbench/client'
import { buildPluginDetailHref } from '../../workbench/paths'
import { getWorkbenchDirectoryHref } from '../../workbench/route-directory'
import { resolveWorkbenchEntryLink } from '../../workbench/entry-link'
import { useWorkbenchTargetSnapshot } from '../../workbench/runtime'
import { useOptionalRuntimeManagementClient } from '../../runtime'
import { openLogsTab } from '../log_viewer/openLogs'
import { executePluginLifecycleCommand } from '../plugins/usePluginLifecycle'
import { useOptionalAppLocale } from '../frames/AppLocaleProvider'
import { usePluginOverview } from '../plugins/pluginOverview'
import { findPluginByRoute, pluginAttention } from '../plugins/pluginOverviewModel'
import { useWorkbenchNavigation } from './context'
import { isActiveHotkeyScope } from './hotkeyScope'

import { getBuiltinPages } from './navigationItems'
import { useOptionalWorkspaceSession } from './workspaceContext'
import type { WorkspaceSession } from './session'
import { SidebarPinButton } from './SidebarPinButton'
import { PluginConfigurationButton } from './PluginConfigurationButton'
import { WorkbenchEntryIcon } from './WorkbenchEntryIcon'
import {
	groupApplicationEntries,
	groupPublicationEntries,
	publicationNavigation,
	type PageEntry,
} from './applicationCatalog'
import {
	getPanelRegionLabel,
	panelUnavailable,
	usePluginPanelDirectory,
	type PluginPanelDirectoryState,
} from './PluginPanelDirectory'

/** A Shell-owned workspace action listed by the command palette. */
export type WorkspaceCommand = Readonly<{
	id: string
	label: string
	description: string
	keywords?: string
	shortcut?: string
	disabled?: boolean
	run(): void
}>

const NO_COMMANDS: readonly WorkspaceCommand[] = []
const LINK_SELECTOR = '.plx-workspace-navigation__link:not(:disabled):not([hidden] *)'

/** Arrow keys move between visible entries in render order; Enter on the query runs the first one. */
function moveFocus(event: KeyboardEvent, container: HTMLElement) {
	if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
	const links = [...container.querySelectorAll<HTMLElement>(LINK_SELECTOR)]
	if (links.length === 0) return
	const target = event.target as HTMLElement
	const index = links.indexOf(target)
	const input = container.querySelector<HTMLElement>('input')
	if (index === -1 && target !== input) return
	event.preventDefault()
	if (index === -1) {
		links[event.key === 'ArrowDown' ? 0 : links.length - 1]?.focus()
	} else if (event.key === 'ArrowDown') {
		links[index + 1]?.focus()
	} else if (index === 0) {
		input?.focus()
	} else {
		links[index - 1]?.focus()
	}
	;(document.activeElement as HTMLElement | null)?.scrollIntoView?.({ block: 'nearest' })
}

type PublicationFilter = 'apps' | 'tabs' | 'all' | 'ready' | 'pinned'

type WorkspaceNavigationProps = {
	commands?: readonly WorkspaceCommand[]
	mode?: 'publications' | 'all'
	defaultFilter?: 'apps' | 'all'
	activePluginRoute?: string | null
	activeEntryKey?: string
	onChosen?: () => void
	autofocus?: boolean
	onShowNavigation?: () => void
}

/** Publication categories organize discovery; native TabGroups remain user-owned layout. */
export function WorkspaceNavigation({ autofocus = false, ...props }: WorkspaceNavigationProps) {
	const locale = useOptionalAppLocale()
	const opts = { locale }
	const session = useOptionalWorkspaceSession()
	const snapshot = useWorkbenchTargetSnapshot(null)
	const container = useRef<HTMLDivElement>(null)
	const [query, setQuery] = useState('')
	const [pubFilter, setPubFilter] = useState<PublicationFilter>(props.defaultFilter ?? 'all')
	const compact = props.mode === 'publications'
	const { hasRouteApps, hasTabEntries } = useMemo(() => {
		let routes = false
		let tabs = false
		for (const entry of snapshot.layout?.entries ?? []) {
			if (entry.placement.kind === 'tab') tabs = true
			else if (entry.placement.kind === 'route' && entry.placement.navigation) routes = true
		}
		return { hasRouteApps: routes, hasTabEntries: tabs }
	}, [snapshot.layout])
	const effectivePubFilter: PublicationFilter =
		pubFilter === 'apps' && !hasRouteApps
			? 'all'
			: pubFilter === 'tabs' && !hasTabEntries
				? 'all'
				: pubFilter
	// Focus the command palette input in the first commit, before mounting its result rows.
	const resultsReady = useDeferredValue(true, !autofocus)
	useEffect(() => {
		const element = container.current
		if (!element) return
		// Delegated so result rows stay plain buttons; native listener keeps the container non-interactive.
		const listener = (event: KeyboardEvent) => moveFocus(event, element)
		element.addEventListener('keydown', listener)
		return () => element.removeEventListener('keydown', listener)
	}, [])
	useEffect(() => {
		if (compact) return
		const element = container.current
		if (!element) return
		const clearPrimary = () => {
			for (const node of element.querySelectorAll<HTMLElement>('[data-palette-primary]')) {
				node.removeAttribute('data-palette-primary')
			}
		}
		const syncPrimary = () => {
			clearPrimary()
			const activeEl = document.activeElement
			const input = element.querySelector<HTMLElement>('input')
			if (!activeEl || activeEl === input || !element.contains(activeEl)) {
				const first = element.querySelector<HTMLElement>(LINK_SELECTOR)
				first?.setAttribute('data-palette-primary', 'true')
			}
		}
		const frame = requestAnimationFrame(syncPrimary)
		const onFocusIn = (event: FocusEvent) => {
			const input = element.querySelector<HTMLElement>('input')
			if (event.target === input) syncPrimary()
			else clearPrimary()
		}
		element.addEventListener('focusin', onFocusIn)
		return () => {
			cancelAnimationFrame(frame)
			element.removeEventListener('focusin', onFocusIn)
		}
	}, [compact, query, resultsReady])
	useEffect(() => {
		if (!compact) return
		const onGlobalKey = (event: KeyboardEvent) => {
			if (event.key !== '/' || event.metaKey || event.ctrlKey || event.altKey) return
			const target = event.target as HTMLElement | null
			if (
				target &&
				(target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
			) {
				return
			}
			if (!isActiveHotkeyScope(container.current, event.target)) return
			const input = container.current?.querySelector<HTMLInputElement>('input[type="search"]')
			if (!input) return
			event.preventDefault()
			input.focus()
		}
		window.addEventListener('keydown', onGlobalKey)
		return () => window.removeEventListener('keydown', onGlobalKey)
	}, [compact])
	const results = session ? (
		<SessionNavigation {...props} session={session} query={query} pubFilter={effectivePubFilter} />
	) : (
		<NavigationResults {...props} query={query} pubFilter={effectivePubFilter} />
	)
	return (
		<div
			ref={container}
			className="plx-workspace-navigation"
			data-compact={compact || undefined}
			data-plx-hotkey-scope="workspace-navigation"
		>
			<div className="plx-workspace-navigation__search">
				<TextInput
					aria-label={compact ? m['nav.searchApps']({}, opts) : m['nav.searchWorkspace']({}, opts)}
					type={compact ? 'search' : undefined}
					placeholder={
						compact
							? m['nav.searchApps']({}, opts)
							: props.commands?.length
								? m['nav.searchAllPlaceholder']({}, opts)
								: m['nav.searchEntriesPlaceholder']({}, opts)
					}
					leftSection={<IconSearch size={15} />}
					rightSection={
						query ? (
							<CloseButton
								size="xs"
								aria-label={m['common.clear']({}, opts)}
								onClick={() => setQuery('')}
							/>
						) : undefined
					}
					value={query}
					onChange={(event) => setQuery(event.currentTarget.value)}
					autoFocus={autofocus}
					data-autofocus={autofocus || undefined}
					size="xs"
					onKeyDown={(event) => {
						if (event.key === 'Enter') {
							event.preventDefault()
							container.current?.querySelector<HTMLElement>(LINK_SELECTOR)?.click()
						} else if (event.key === 'Escape' && query) {
							event.preventDefault()
							event.stopPropagation()
							setQuery('')
						}
					}}
				/>
				{compact && (
					<SegmentedControl
						size="xs"
						value={effectivePubFilter}
						onChange={(next) =>
							setPubFilter(next === 'apps' || next === 'tabs' || next === 'ready' ? next : 'all')
						}
						data={
							hasRouteApps && hasTabEntries
								? [
										{ value: 'apps', label: m['nav.filterApps']({}, opts) },
										{ value: 'tabs', label: m['nav.filterPluginTabs']({}, opts) },
										{ value: 'all', label: m['nav.filterAll']({}, opts) },
									]
								: [
										{ value: 'all', label: m['nav.filterAll']({}, opts) },
										{ value: 'ready', label: m['nav.filterReady']({}, opts) },
									]
						}
					/>
				)}
			</div>
			{resultsReady ? (
				results
			) : (
				<div className="plx-workspace-navigation__scroll" aria-busy="true" />
			)}
			{!compact && (
				<Text size="xs" c="dimmed">
					{m['nav.paletteHint']({}, opts)}
				</Text>
			)}
		</div>
	)
}

type NavigationResultsProps = Omit<WorkspaceNavigationProps, 'autofocus'> & {
	query: string
	pubFilter?: PublicationFilter
}

function SessionNavigation(props: NavigationResultsProps & { session: WorkspaceSession }) {
	useWorkbenchState(props.session.workbench, (state) => state.revision)
	return props.mode === 'publications' ? (
		<NavigationResults {...props} />
	) : (
		<ConnectedNavigation {...props} />
	)
}
function ConnectedNavigation({
	session,
	...props
}: NavigationResultsProps & { session: WorkspaceSession }) {
	const panels = usePluginPanelDirectory(session)
	return <NavigationResults {...props} session={session} panels={panels} />
}
function NavigationResults({
	query,
	pubFilter = 'all',
	commands = NO_COMMANDS,
	onChosen,
	onShowNavigation,
	mode = 'all',
	activePluginRoute,
	activeEntryKey,
	panels,
	session,
}: NavigationResultsProps & { session?: WorkspaceSession; panels?: PluginPanelDirectoryState }) {
	const locale = useOptionalAppLocale()
	const opts = { locale }
	const navigation = useWorkbenchNavigation()
	const management = useOptionalRuntimeManagementClient()
	const queryClient = useContext(QueryClientContext)
	const [busyPluginRoute, setBusyPluginRoute] = useState<string | null>(null)
	const snapshot = useWorkbenchTargetSnapshot(null)
	const plugins = usePluginOverview()
	const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set())
	const compact = mode === 'publications'
	const toggleGroup = (key: string) =>
		setCollapsed((previous) => {
			const next = new Set(previous)
			if (next.has(key)) next.delete(key)
			else next.add(key)
			return next
		})
	const [routeEntry, setRouteEntry] = useState<PageEntry>()
	const [routePath, setRoutePath] = useState('')
	const [routeAction, setRouteAction] = useState<'open' | 'pin'>('open')
	const needle = query.trim().toLocaleLowerCase()
	const matches = (text: string) => !needle || text.toLocaleLowerCase().includes(needle)
	const entries = useMemo(
		() =>
			[...(snapshot.layout?.entries ?? [])]
				.filter((entry): entry is PageEntry => entry.placement.kind !== 'panel')
				.sort((left, right) => {
					const leftOrder = left.placement.order ?? 0
					const rightOrder = right.placement.order ?? 0
					return (
						leftOrder - rightOrder ||
						left.target.displayName.localeCompare(right.target.displayName)
					)
				}),
		[snapshot.layout],
	)
	const open = (href: string) => {
		navigation.navigate(href)
		onChosen?.()
	}
	const openEntry = (entry: PageEntry) => {
		if (entry.placement.kind === 'tab') {
			open(
				`${buildPluginDetailHref(entry.target.node)}?entry=${encodeURIComponent(entry.descriptor.key)}`,
			)
			return
		}
		const route = snapshot.directory.routes.find((candidate) => candidate.entry === entry)
		if (route?.compiled.segments.some((segment) => segment.parameter)) {
			setRouteAction('open')
			setRouteEntry(entry)
			setRoutePath(entry.placement.path)
			return
		}
		open(getWorkbenchDirectoryHref(snapshot.directory, entry.target.node, entry.placement.path))
	}
	const togglePin = (entry: PageEntry) => {
		if (!session) return
		const shortcut: WorkbenchEntryLink = {
			target: entry.target.node,
			entryKey: entry.descriptor.key,
		}
		if (
			!session.isSidebarShortcut(shortcut) &&
			entry.placement.kind === 'route' &&
			snapshot.directory.routes
				.find((candidate) => candidate.entry === entry)
				?.compiled.segments.some((segment) => segment.parameter)
		) {
			setRouteAction('pin')
			setRouteEntry(entry)
			setRoutePath(entry.placement.path)
			return
		}
		void session
			.setSidebarShortcut(shortcut, !session.isSidebarShortcut(shortcut))
			.catch((error: unknown) => session.report(error))
	}
	const visiblePlugins = (mode === 'all' ? (plugins.overview?.plugins ?? []) : []).filter(
		(plugin) => matches(`${plugin.label.text} ${plugin.route}`),
	)
	const pluginGroups = [
		{ key: 'running', label: m['catalog.statusRunning']({}, opts) },
		{ key: 'stopped', label: m['catalog.statusStopped']({}, opts) },
		{ key: 'unavailable', label: m['catalog.statusUnavailable']({}, opts) },
	]
		.map((group) => ({
			key: group.key,
			label: group.label,
			entries: visiblePlugins
				.filter(
					(plugin) =>
						(plugin.availability === 'unavailable' ? 'unavailable' : plugin.lifecycleState) ===
						group.key,
				)
				.sort(
					(left, right) =>
						left.label.text.localeCompare(right.label.text) ||
						left.route.localeCompare(right.route),
				),
		}))
		.filter((group) => group.entries.length > 0)
	const builtinPages = useMemo(() => getBuiltinPages(locale), [locale])
	const visibleBuiltins = (mode === 'all' ? builtinPages : []).filter((page) =>
		matches(`${page.label} ${page.href} ${page.description}`),
	)
	const catalogGroups = compact ? plugins.overview?.sections : undefined
	const applicationSections = useMemo(
		() =>
			groupApplicationEntries(
				compact
					? entries.filter((entry) => entry.placement.kind === 'tab' || entry.placement.navigation)
					: entries,
				catalogGroups,
			),
		[catalogGroups, compact, entries],
	)
	const visibleSections = applicationSections
		.map(({ key, label: sectionLabel, entries: applications }) => ({
			key,
			label: sectionLabel,
			entries: applications.filter((entry) => {
				const { label, group } = publicationNavigation(entry)
				const { placement } = entry
				if (compact && pubFilter !== 'all') {
					const ownerRoute = formatPluginNodeRoute(entry.target.node)
					const ownerStatus = findPluginByRoute(plugins.overview, ownerRoute)
					if (pubFilter === 'apps' && placement.kind !== 'route') return false
					if (pubFilter === 'tabs' && placement.kind !== 'tab') return false
					if (pubFilter === 'ready' && ownerStatus?.lifecycleState !== 'running') return false
				}
				return matches(
					`${sectionLabel ?? ''} ${entry.target.displayName} ${entry.descriptor.key} ${group?.label ?? ''} ${label} ${placement.kind === 'route' ? `${placement.title} ${placement.path}` : ''}`,
				)
			}),
		}))
		.filter((section) => section.entries.length > 0)
	const visiblePanels = (panels?.entries ?? []).filter((entry) =>
		matches(
			`${entry.placement.label} ${entry.descriptor.key} ${entry.target.displayName} ${getPanelRegionLabel(entry.placement.region, locale)} 插件扩展 extension`,
		),
	)
	const openPanel = (entry: (typeof visiblePanels)[number]) => {
		if (!panels || panelUnavailable(entry, panels.running, locale)) return
		void panels.session
			.openPanel(entry)
			.then(() => onChosen?.())
			.catch((error: unknown) => panels.session.report(error))
	}
	const visibleCommands = (mode === 'all' ? commands : []).filter((command) =>
		matches(`${command.label} ${command.description} ${command.keywords ?? ''} 命令 command`),
	)
	const runCommand = (command: WorkspaceCommand) => {
		if (command.disabled) return
		onChosen?.()
		command.run()
	}
	const showTool = Boolean(
		mode === 'all' && onShowNavigation && matches('插件目录 固定工具 navigation plugins directory'),
	)
	const openTool = () => {
		onShowNavigation?.()
		onChosen?.()
	}
	const selectedRoute = snapshot.directory.routes.find(
		(candidate) => candidate.entry === routeEntry,
	)
	let concretePage: { link: WorkbenchEntryLink; href: string } | undefined
	if (selectedRoute) {
		try {
			const link = readWorkbenchEntryLink({
				target: selectedRoute.entry.target.node,
				entryKey: selectedRoute.entry.descriptor.key,
				location: routePath,
			})
			const { href } = resolveWorkbenchEntryLink(link, snapshot)
			if (href !== undefined) concretePage = { link, href }
		} catch {
			/* Keep malformed paths visibly unavailable for both open and pin. */
		}
	}
	const runPluginLifecycleAction = async (
		route: string,
		pluginLabel: string,
		address: PageEntry['target']['node'],
		command: 'start' | 'restart',
	) => {
		if (!management || !queryClient) return
		setBusyPluginRoute(route)
		try {
			await executePluginLifecycleCommand({
				management,
				queryClient,
				owner: address,
				label: pluginLabel,
				command,
				locale,
			})
		} finally {
			setBusyPluginRoute(null)
		}
	}
	const openPluginLogs = (plugin: PluginStatusSnapshot) => {
		openLogsTab(navigation, {
			plugin: plugin.address,
			pluginLabel: plugin.label.text,
			locale,
		})
		onChosen?.()
	}
	const openEntryInNewTab = (entry: PageEntry) => {
		if (entry.placement.kind === 'route' && entry.placement.frame === 'standalone') return
		const routeTarget = snapshot.routes.find((candidate) => candidate.entry === entry)
		if (routeTarget?.compiled.segments.some((segment) => Boolean(segment.parameter))) return
		const href =
			entry.placement.kind === 'route'
				? getWorkbenchDirectoryHref(snapshot.directory, entry.target.node, entry.placement.path)
				: `${buildPluginDetailHref(entry.target.node)}?entry=${encodeURIComponent(entry.descriptor.key)}`
		const { label } = publicationNavigation(entry)
		navigation.openTab({ path: href, title: label })
	}
	const renderPublications = (pages: readonly PageEntry[]) =>
		[...groupPublicationEntries(pages)].map(([key, group]) => (
			<NavigationGroup
				key={key}
				hideHeading={compact && !group.explicit && group.entries.length === 1}
				label={group.label}
				icon={
					group.icon ? (
						<WorkbenchEntryIcon icon={group.icon} icons={snapshot.layout?.icons} size={13} />
					) : undefined
				}
				count={group.entries.length}
				compact={compact}
				expanded={Boolean(needle) || !collapsed.has(key)}
				onToggle={() => toggleGroup(key)}
			>
				{group.entries.map((entry) => {
					const { placement } = entry
					const { label } = publicationNavigation(entry)
					const ownerRoute = formatPluginNodeRoute(entry.target.node)
					const ownerStatus = findPluginByRoute(plugins.overview, ownerRoute)
					const ownerAttention = ownerStatus ? pluginAttention(ownerStatus, locale) : null
					const standalone = placement.kind === 'route' && placement.frame === 'standalone'
					const parameterized =
						placement.kind === 'route' &&
						Boolean(
							snapshot.routes
								.find((candidate) => candidate.entry === entry)
								?.compiled.segments.some((segment) => Boolean(segment.parameter)),
						)
					const locationCue = placement.kind === 'route' ? placement.path : entry.descriptor.key
					const ownerName = entry.target.displayName
					const metaParts = [
						ownerName && ownerName !== label ? ownerName : null,
						locationCue && locationCue !== label ? locationCue : null,
						parameterized ? m['nav.params']({}, { locale }) : null,
					].filter(Boolean)
					const subtitle = metaParts.join(' · ')
					const canStartOwner = Boolean(
						compact &&
						management &&
						queryClient &&
						ownerStatus &&
						ownerStatus.availability === 'available' &&
						ownerStatus.lifecycleState === 'stopped',
					)
					const statusHint = ownerAttention
						? `${ownerAttention.label}${ownerAttention.message ? `：${ownerAttention.message}` : ''}`
						: ownerStatus?.lifecycleState === 'running'
							? m['catalog.statusRunning']({}, { locale })
							: ownerStatus?.lifecycleState === 'stopped'
								? m['nav.ownerPluginStopped']({}, { locale })
								: undefined
					return (
						<NavigationItem
							key={`${ownerRoute}:${entry.descriptor.key}`}
							label={label}
							compact={compact}
							compactSubtitle={subtitle || undefined}
							icon={
								<WorkbenchEntryIcon
									icon={placement.icon}
									icons={snapshot.layout?.icons}
									size={15}
								/>
							}
							detail={[
								label,
								group.label,
								locationCue,
								statusHint,
								standalone ? m['nav.standalonePage']({}, { locale }) : undefined,
							]
								.filter(Boolean)
								.join('\n')}
							description={
								standalone
									? m['nav.standalonePage']({}, opts)
									: placement.kind === 'tab'
										? m['nav.pluginWorkTab']({}, opts)
										: placement.title
							}
							statusTone={ownerAttention?.tone ?? ownerStatus?.lifecycleState}
							active={activePluginRoute === ownerRoute && activeEntryKey === entry.descriptor.key}
							onOpen={() => openEntry(entry)}
							onStartOwner={
								canStartOwner
									? () =>
											void runPluginLifecycleAction(
												ownerRoute,
												ownerName || label,
												entry.target.node,
												'start',
											)
									: undefined
							}
							startingOwner={busyPluginRoute === ownerRoute}
							onOpenNewTab={
								compact && session && !standalone && !parameterized
									? () => openEntryInNewTab(entry)
									: undefined
							}
							pinned={session?.isSidebarShortcut({
								target: entry.target.node,
								entryKey: entry.descriptor.key,
							})}
							onTogglePin={session ? () => togglePin(entry) : undefined}
							configTarget={compact && session ? entry.target : undefined}
							standalone={standalone}
						/>
					)
				})}
			</NavigationGroup>
		))
	return (
		<>
			<ScrollArea className="plx-workspace-navigation__scroll" type="auto" offsetScrollbars>
				<Stack gap={compact ? 4 : 'md'} pr={0}>
					{showTool && (
						<Stack gap={3}>
							<Text size="xs" c="dimmed" fw={600}>
								{m['nav.pinnedTools']({}, { locale })}
							</Text>
							<NavigationItem
								label={m['nav.pluginDirectory']({}, { locale })}
								description={m['nav.showOrReopenThePlugin']({}, { locale })}
								icon={<IconPuzzle size={15} stroke={1.7} aria-hidden />}
								onOpen={openTool}
							/>
						</Stack>
					)}
					{panels?.owner && visiblePanels.length > 0 && (
						<Stack
							gap={3}
							component="section"
							aria-label={m['nav.activePluginExtensions']({}, { locale })}
						>
							<Text size="xs" c="dimmed" fw={600}>
								{m['nav.activePluginExtensions']({}, { locale })}
							</Text>
							{visiblePanels.map((entry) => {
								const unavailable = panelUnavailable(entry, panels.running, locale)
								const opened = panels.session.isPanelOpen(entry)
								return (
									<Button
										key={entry.descriptor.key}
										variant="subtle"
										justify="start"
										className="plx-workspace-navigation__link"
										leftSection={
											entry.placement.icon ? (
												<WorkbenchEntryIcon
													icon={entry.placement.icon}
													icons={panels.snapshot.layout?.icons}
													size={14}
												/>
											) : undefined
										}
										disabled={!!unavailable}
										onClick={() => openPanel(entry)}
									>
										{entry.placement.label} · {getPanelRegionLabel(entry.placement.region, locale)}{' '}
										·{' '}
										{unavailable ??
											(opened ? m['nav.open2']({}, { locale }) : m['common.open']({}, opts))}
									</Button>
								)
							})}
						</Stack>
					)}
					{visibleBuiltins.length > 0 && (
						<Stack gap={3}>
							<Text size="xs" c="dimmed" fw={600}>
								{m['notifications.fallbackTitle']({}, opts)}
							</Text>
							{visibleBuiltins.map((page) => {
								const PageIcon = page.icon
								return (
									<NavigationItem
										key={page.href}
										label={page.label}
										description={page.description}
										icon={<PageIcon size={15} stroke={1.7} aria-hidden />}
										onOpen={() => open(page.href)}
									/>
								)
							})}
						</Stack>
					)}
					{visibleCommands.length > 0 && (
						<Stack gap={3} component="section" aria-label={m['nav.groupCommands']({}, opts)}>
							<Text size="xs" c="dimmed" fw={600}>
								{m['nav.commands']({}, { locale })}
							</Text>
							{visibleCommands.map((command) => (
								<NavigationItem
									key={command.id}
									label={command.label}
									description={command.description}
									icon={<IconPrompt size={15} stroke={1.7} aria-hidden />}
									shortcut={command.shortcut}
									disabled={command.disabled}
									onOpen={() => runCommand(command)}
								/>
							))}
						</Stack>
					)}
					{mode === 'all' && plugins.error && (
						<Alert color="red" title={m['nav.failedToLoadPlugins']({}, { locale })}>
							{plugins.error}
						</Alert>
					)}
					{compact && !plugins.hasSnapshot && plugins.error && (
						<Alert color="yellow" title={m['nav.failedToLoadPluginGroups']({}, { locale })}>
							<Group gap="xs">
								<Text size="xs">{plugins.error}</Text>
								<Button size="compact-xs" variant="subtle" onClick={() => void plugins.refetch()}>
									{m['common.retry']({}, opts)}
								</Button>
							</Group>
						</Alert>
					)}
					{mode === 'all' && plugins.isLoading && (
						<Text size="xs" role="status" c="dimmed">
							{m['nav.loadingPluginDirectory']({}, { locale })}
						</Text>
					)}
					{pluginGroups.map((group) => (
						<NavigationGroup
							key={group.key}
							label={group.label}
							count={group.entries.length}
							compact={compact}
							expanded={Boolean(needle) || !collapsed.has(group.key)}
							onToggle={() => toggleGroup(group.key)}
						>
							{group.entries.map((plugin) => {
								const attention = pluginAttention(plugin, locale)
								const status = attention?.label ?? group.label
								const canStart = Boolean(
									management &&
									queryClient &&
									plugin.availability === 'available' &&
									plugin.lifecycleState === 'stopped',
								)
								const canRestart = Boolean(
									management &&
									queryClient &&
									plugin.availability === 'available' &&
									plugin.lifecycleState === 'running',
								)
								const busy = busyPluginRoute === plugin.route
								return (
									<NavigationItem
										key={plugin.route}
										label={plugin.label.text}
										description={status}
										compact={compact}
										icon={
											!compact ? (
												<IconPlugConnected size={15} stroke={1.7} aria-hidden />
											) : undefined
										}
										detail={`${plugin.label.text}
${plugin.route}
${status}${attention?.message ? ` · ${attention.message}` : ''}`}
										statusTone={attention?.tone ?? plugin.lifecycleState}
										statusLabel={status}
										active={activePluginRoute === plugin.route}
										onOpen={() => open(buildPluginDetailHref(plugin.address))}
										quickActions={
											<>
												{canStart && (
													<Tooltip label={m['palette.actionStart']({}, opts)}>
														<ActionIcon
															size="sm"
															variant="subtle"
															color="teal"
															loading={busy}
															aria-label={`${m['palette.actionStart']({}, opts)} · ${plugin.label.text}`}
															onClick={(event) => {
																event.stopPropagation()
																void runPluginLifecycleAction(
																	plugin.route,
																	plugin.label.text,
																	plugin.address,
																	'start',
																)
															}}
														>
															<IconPlayerPlay size={13} aria-hidden />
														</ActionIcon>
													</Tooltip>
												)}
												{canRestart && (
													<Tooltip label={m['palette.actionRestart']({}, opts)}>
														<ActionIcon
															size="sm"
															variant="subtle"
															color="gray"
															loading={busy}
															aria-label={`${m['palette.actionRestart']({}, opts)} · ${plugin.label.text}`}
															onClick={(event) => {
																event.stopPropagation()
																void runPluginLifecycleAction(
																	plugin.route,
																	plugin.label.text,
																	plugin.address,
																	'restart',
																)
															}}
														>
															<IconRotateClockwise size={13} aria-hidden />
														</ActionIcon>
													</Tooltip>
												)}
												<Tooltip label={m['palette.actionLogs']({}, opts)}>
													<ActionIcon
														size="sm"
														variant="subtle"
														color="gray"
														aria-label={`${m['palette.actionLogs']({}, opts)} · ${plugin.label.text}`}
														onClick={(event) => {
															event.stopPropagation()
															openPluginLogs(plugin)
														}}
													>
														<IconTerminal2 size={13} aria-hidden />
													</ActionIcon>
												</Tooltip>
											</>
										}
									/>
								)
							})}
						</NavigationGroup>
					))}
					{snapshot.state === 'loading' && (
						<Text size="xs" role="status" c="dimmed">
							{m['nav.loadingApplicationEntries']({}, { locale })}
						</Text>
					)}
					{snapshot.error && (
						<Alert color="red" title={m['nav.failedToLoadApplications']({}, { locale })}>
							{snapshot.error.message}
						</Alert>
					)}
					{visibleSections.map(({ key, label, entries: applications }) =>
						label ? (
							<NavigationGroup
								key={key}
								catalogSection
								label={label}
								count={applications.length}
								compact
								expanded={Boolean(needle) || !collapsed.has(key)}
								onToggle={() => toggleGroup(key)}
							>
								{renderPublications(applications)}
							</NavigationGroup>
						) : (
							<Fragment key={key}>{renderPublications(applications)}</Fragment>
						),
					)}
					{visibleBuiltins.length === 0 &&
						visiblePlugins.length === 0 &&
						visibleSections.length === 0 &&
						visiblePanels.length === 0 &&
						visibleCommands.length === 0 &&
						!showTool && (
							<Text c="dimmed" size="sm">
								{m['nav.noMatchingEntries']({}, { locale })}
							</Text>
						)}
				</Stack>
			</ScrollArea>
			<Modal
				opened={Boolean(routeEntry)}
				onClose={() => setRouteEntry(undefined)}
				title={
					routeAction === 'pin'
						? m['nav.pinConcretePageToSidebar']({}, { locale })
						: m['nav.enterConcretePagePath']({}, { locale })
				}
				size="sm"
				centered
			>
				<Stack gap="sm">
					<Text size="sm" c="dimmed">
						{m['nav.replacePathParametersWithConcrete']({}, { locale })}
					</Text>
					<TextInput
						label={m['nav.pagePath']({}, { locale })}
						description={selectedRoute?.compiled.path}
						value={routePath}
						onChange={(event) => setRoutePath(event.currentTarget.value)}
						data-autofocus
					/>
					<Button
						disabled={!concretePage}
						onClick={() => {
							if (!concretePage) return
							if (routeAction === 'pin' && session) {
								void session
									.setSidebarShortcut(concretePage.link, true)
									.then(() => setRouteEntry(undefined))
									.catch((error: unknown) => session.report(error))
								return
							}
							open(concretePage.href)
							setRouteEntry(undefined)
						}}
					>
						{routeAction === 'pin'
							? m['nav.pinToSidebar']({}, opts)
							: m['nav.openPage']({}, { locale })}
					</Button>
				</Stack>
			</Modal>
		</>
	)
}

function NavigationItem({
	label,
	description,
	compactSubtitle,
	icon,
	onOpen,
	onStartOwner,
	startingOwner = false,
	onOpenNewTab,
	standalone = false,
	active = false,
	compact = false,
	detail,
	statusTone,
	statusLabel,
	pinned,
	onTogglePin,
	configTarget,
	quickActions,
	shortcut,
	disabled = false,
}: {
	label: string
	description: string
	compactSubtitle?: string
	icon?: ReactNode
	onOpen(): void
	onStartOwner?: () => void
	startingOwner?: boolean
	onOpenNewTab?: () => void
	standalone?: boolean
	active?: boolean
	compact?: boolean
	detail?: string
	statusTone?: string
	statusLabel?: string
	pinned?: boolean
	onTogglePin?: () => void
	configTarget?: PageEntry['target']
	quickActions?: ReactNode
	shortcut?: string
	disabled?: boolean
}) {
	const locale = useOptionalAppLocale()
	const title = detail ?? `${label} · ${description}`
	const pin = onTogglePin && (
		<SidebarPinButton label={label} pinned={pinned} onToggle={onTogglePin} />
	)
	const link = (
		<Button
			title={compact ? undefined : title}
			aria-label={compact ? [label, statusLabel].filter(Boolean).join(' · ') : undefined}
			leftSection={
				compact ? (
					statusTone || icon ? (
						<Group gap={6} wrap="nowrap">
							{statusTone ? (
								<span
									className="plx-workspace-navigation__status"
									data-tone={statusTone}
									aria-hidden
								/>
							) : null}
							{icon ? (
								<span className="plx-workspace-navigation__paletteIcon" aria-hidden>
									{icon}
								</span>
							) : null}
						</Group>
					) : undefined
				) : icon ? (
					<span className="plx-workspace-navigation__paletteIcon" aria-hidden>
						{icon}
					</span>
				) : undefined
			}
			variant={active ? 'light' : 'subtle'}
			aria-current={active ? 'page' : undefined}
			justify="start"
			className="plx-workspace-navigation__link"
			onClick={onOpen}
			disabled={disabled}
			rightSection={
				standalone ? (
					<IconArrowUpRight size={14} aria-hidden />
				) : shortcut ? (
					<kbd className="plx-workspace-navigation__shortcut">{shortcut}</kbd>
				) : undefined
			}
		>
			<span className="plx-workspace-navigation__textWrap">
				<Text
					component="span"
					size="sm"
					truncate="end"
					display="block"
					fw={compact ? 550 : undefined}
				>
					{label}
				</Text>
				{compact && compactSubtitle ? (
					<Text
						component="span"
						size="xs"
						c="dimmed"
						truncate="end"
						display="block"
						className="plx-workspace-navigation__sub"
					>
						{compactSubtitle}
					</Text>
				) : !compact ? (
					<Text component="span" size="xs" c="dimmed" truncate="end" display="block">
						{description}
					</Text>
				) : null}
			</span>
		</Button>
	)
	return (
		<Group gap={2} wrap="nowrap" className="plx-workspace-navigation__item">
			{compact ? (
				<Tooltip
					label={title}
					multiline
					maw={420}
					openDelay={400}
					events={{ hover: true, focus: true, touch: false }}
				>
					{link}
				</Tooltip>
			) : (
				link
			)}
			{quickActions && (
				<Group gap={2} wrap="nowrap" className="plx-workspace-navigation__quickActions">
					{quickActions}
				</Group>
			)}
			{onStartOwner && (
				<Tooltip label={m['nav.startOwnerPlugin']({}, { locale })}>
					<ActionIcon
						size="sm"
						variant="light"
						color="teal"
						loading={startingOwner}
						className="plx-workspace-navigation__startOwner"
						aria-label={m['nav.startPluginFor']({ label }, { locale })}
						onClick={onStartOwner}
					>
						<IconPlayerPlay size={13} aria-hidden />
					</ActionIcon>
				</Tooltip>
			)}
			{pin}
			{onOpenNewTab && (
				<Tooltip label={m['apps.openInNewTab']({}, { locale })}>
					<ActionIcon
						size="sm"
						variant="subtle"
						color="gray"
						className="plx-workspace-navigation__newTab"
						aria-label={m['apps.openInNewTab2']({ label }, { locale })}
						onClick={onOpenNewTab}
					>
						<IconExternalLink size={14} aria-hidden />
					</ActionIcon>
				</Tooltip>
			)}
			{configTarget && (
				<PluginConfigurationButton owner={configTarget.node} label={configTarget.displayName} />
			)}
		</Group>
	)
}

function NavigationGroup({
	hideHeading = false,
	catalogSection,
	label,
	icon,
	count,
	compact,
	expanded,
	onToggle,
	children,
}: {
	label: string
	icon?: ReactNode
	hideHeading?: boolean
	catalogSection?: boolean
	count: number
	compact: boolean
	expanded: boolean
	onToggle(): void
	children: ReactNode
}) {
	return (
		<section
			role="group"
			aria-label={label}
			className="plx-workspace-navigation__group"
			data-catalog-section={catalogSection}
		>
			{hideHeading ? null : compact ? (
				<button
					type="button"
					className="plx-workspace-navigation__group-heading"
					aria-expanded={expanded}
					onClick={onToggle}
					title={label}
				>
					<IconChevronRight size={12} className="plx-workspace-navigation__chevron" aria-hidden />
					{icon}
					<span className="plx-workspace-navigation__group-label">{label}</span>
					<span className="plx-workspace-navigation__count">{count}</span>
				</button>
			) : (
				<Group gap={5} wrap="nowrap">
					{icon}
					<Text size="xs" c="dimmed" fw={600}>
						{label} · {count}
					</Text>
				</Group>
			)}
			<div hidden={!hideHeading && compact && !expanded} className="plx-workspace-navigation__rows">
				{children}
			</div>
		</section>
	)
}
