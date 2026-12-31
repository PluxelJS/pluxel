import { baseLocale, type Locale } from '#i18n'
import { m } from '#i18n/messages'
import {
	ActionIcon,
	Alert,
	Badge,
	Button,
	Group,
	Loader,
	SimpleGrid,
	Skeleton,
	Text,
	Title,
	Tooltip,
} from '@mantine/core'
import { pluginNodeIndexKey } from '@pluxel/core'
import {
	IconAlertCircle,
	IconAlertTriangle,
	IconArrowRight,
	IconChevronDown,
	IconChevronRight,
	IconCircleCheck,
	IconInfoCircle,
	IconLock,
	IconLockOpen,
	IconPlayerPlay,
	IconPlugConnected,
	IconRotateClockwise,
	IconShieldCheck,
	IconTerminal2,
	IconTopologyStar3,
} from '@tabler/icons-react'
import { QueryClientContext, useQuery } from '@tanstack/react-query'
import { useWorkbenchState } from '@worksplit/react'
import { useContext, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react'
import type { PluginStatusSnapshot, RuntimeMeta } from '@pluxel/services/management/client'
import {
	runtimeErrorMessage,
	useOptionalRuntimeManagementClient,
	type RuntimeLogLine,
} from '../../runtime'
import {
	resolveVaultEntryHref,
	resolveWorkbenchEntryLink,
	sidebarShortcutId,
} from '../../workbench/entry-link'
import {
	useOptionalWorkbenchTargetSnapshot,
	useWorkbenchTargetSnapshot,
} from '../../workbench/runtime'
import { useOptionalAppLocale } from '../frames/AppLocaleProvider'
import { formatTime, messageToText, oneLine, stripAnsi } from '../log_viewer/logFormatting'
import { bucketForLogLevel } from '../log_viewer/logStreamStore'
import { openLogsTab } from '../log_viewer/openLogs'
import { useLogStream } from '../log_viewer/useLogStream'
import { managementQueryKeys } from '../managementQuery'
import { notifyAndRecord } from '../notifications/notifyBridge'
import { buildLogsHref } from '../router/logsSearch'
import { RouterLinkAdapter } from '../router/RouterLinkAdapter'
import { describePluginControlBatchFailure } from '../plugins/pluginControlBatchPresentation'
import { usePluginOverview } from '../plugins/pluginOverview'
import {
	isBlockingAttention,
	pluginAttention,
	type PluginAttention,
} from '../plugins/pluginOverviewModel'
import { applyPluginLifecycleCommands } from '../plugins/pluginStatusActions'
import { executePluginLifecycleCommand } from '../plugins/usePluginLifecycle'
import { useRuntimeMeta } from '../product'
import { useRuntimeUpdates } from '../runtimeUpdates'
import { useOptionalWorkspaceNavigation } from '../workbench/context'
import { WorkbenchEntryIcon } from '../workbench/WorkbenchEntryIcon'
import { useOptionalWorkspaceSession } from '../workbench/workspaceContext'

type PluxelPlatformSnapshot = RuntimeMeta['platform']

export function HomeIntro() {
	const locale = useOptionalAppLocale()
	const opts = { locale }
	const overview = usePluginOverview()
	const runtimeMeta = useRuntimeMeta()
	const session = useOptionalWorkspaceSession()
	const platform = runtimeMeta?.platform
	const summary = overview.overview?.summary
	const statuses = useMemo(() => overview.overview?.plugins ?? [], [overview.overview?.plugins])

	const { blockingAttention, diagnosticGroups } = useMemo(() => {
		const blocking: AttentionItem[] = []
		const groupMap = new Map<
			string,
			{ label: string; message: string; plugins: PluginStatusSnapshot[] }
		>()
		for (const plugin of statuses) {
			const reason = pluginAttention(plugin, locale)
			if (!reason) continue
			if (isBlockingAttention(reason)) {
				blocking.push({ plugin, reason })
			} else {
				const msg = reason.message ?? ''
				const key = `${reason.label}::${msg}`
				const existing = groupMap.get(key)
				if (existing) {
					existing.plugins.push(plugin)
				} else {
					groupMap.set(key, { label: reason.label, message: msg, plugins: [plugin] })
				}
			}
		}
		return {
			blockingAttention: blocking,
			diagnosticGroups: [...groupMap.values()].sort((a, b) => b.plugins.length - a.plugins.length),
		}
	}, [locale, statuses])

	const loading = !overview.hasSnapshot && overview.isLoading
	const metrics = [
		{
			key: 'total',
			label: m['home.metricTotal']({}, opts),
			value: summary?.total,
			to: '/plugins?filter=all',
		},
		{
			key: 'running',
			label: m['home.metricRunning']({}, opts),
			value: summary?.running,
			tone: 'running',
			to: '/plugins?filter=running',
		},
		{
			key: 'attention',
			label: m['home.metricAttention']({}, opts),
			value: overview.hasSnapshot ? blockingAttention.length : undefined,
			tone: blockingAttention.length > 0 ? 'attention' : undefined,
			to: '/plugins?filter=attention',
		},
		{
			key: 'auto-start',
			label: m['home.metricAutoStart']({}, opts),
			value: summary?.autoStart,
			tone: 'auto-start',
			to: '/plugins?autoStart=on',
		},
	]

	const compatibilityNotice = platformNotice(platform, locale)
	const hostTitle =
		runtimeMeta?.application?.product?.displayName?.trim() || m['home.title']({}, opts)

	return (
		<main className="plx-home">
			<section className="plx-home__hero" aria-labelledby="plx-home-title">
				<div className="plx-home__heroCopy">
					<Group gap="xs" align="center" wrap="wrap">
						<Title id="plx-home-title" order={1} className="plx-home__title">
							{hostTitle}
						</Title>
						{platform?.runtime.name && (
							<Badge size="xs" variant="light" color="gray">
								{platform.runtime.name}
							</Badge>
						)}
						<OptionalHostStatusBadges />
					</Group>
					{compatibilityNotice ? (
						<Alert
							color="orange"
							icon={<IconInfoCircle size={16} />}
							className="plx-home__platformNotice"
							mt="xs"
						>
							{compatibilityNotice}
						</Alert>
					) : null}
					<Group gap="xs" wrap="wrap" className="plx-home__heroActions">
						<Button
							size="xs"
							component={RouterLinkAdapter}
							to="/plugins"
							leftSection={<IconPlugConnected size={14} />}
						>
							{m['home.openPlugins']({}, opts)}
						</Button>
						<Button
							size="xs"
							component={RouterLinkAdapter}
							to="/logs"
							variant="default"
							leftSection={<IconTerminal2 size={14} />}
						>
							{m['home.openLogs']({}, opts)}
						</Button>
						<Button
							size="xs"
							component={RouterLinkAdapter}
							to="/plugin-graph"
							variant="default"
							leftSection={<IconTopologyStar3 size={14} />}
						>
							{m['home.openGraph']({}, opts)}
						</Button>
					</Group>
				</div>

				<div
					className="plx-home__runtimeSummary"
					aria-label={m['home.runtimeSummaryAria']({}, opts)}
					aria-busy={loading || undefined}
				>
					{metrics.map((metric) => (
						<RouterLinkAdapter
							to={metric.to}
							className="plx-home__metric plx-home__metric--interactive"
							data-tone={metric.tone}
							key={metric.key}
						>
							<Text className="plx-home__metricLabel">{metric.label}</Text>
							{loading ? (
								<Skeleton height={22} width={44} radius="sm" />
							) : (
								<Text
									className="plx-home__metricValue"
									title={
										typeof metric.value === 'number'
											? undefined
											: m['home.metricUnavailable']({}, opts)
									}
								>
									{typeof metric.value === 'number' ? metric.value : '—'}
								</Text>
							)}
						</RouterLinkAdapter>
					))}
				</div>
			</section>

			{session && <PinnedAppsQuickStrip />}

			<SimpleGrid cols={{ base: 1, lg: 2 }} spacing="md" className="plx-home__opsGrid">
				<AttentionPanel
					items={blockingAttention}
					diagnosticGroups={diagnosticGroups}
					loading={loading}
					error={overview.error}
					hasSnapshot={overview.hasSnapshot}
					pluginCount={statuses.length}
					onRetry={() => void overview.refetch()}
				/>
				<OptionalRecentProblemLogs />
			</SimpleGrid>
		</main>
	)
}

function OptionalHostStatusBadges() {
	const client = useOptionalRuntimeManagementClient()
	const queryClient = useContext(QueryClientContext)
	if (!client || !queryClient) return null
	return <HostStatusBadges />
}

function HostStatusBadges() {
	const locale = useOptionalAppLocale()
	const opts = { locale }
	const client = useOptionalRuntimeManagementClient()
	const workbenchSnapshot = useOptionalWorkbenchTargetSnapshot(null)
	const vaultEntry = resolveVaultEntryHref(workbenchSnapshot)
	const securityQuery = useQuery({
		queryKey: managementQueryKeys.securityOverview(),
		queryFn: () => client!.security.readOverview(),
		enabled: Boolean(client),
		staleTime: 30_000,
	})
	const vaultState = securityQuery.data?.vault?.enabled ? securityQuery.data.vault.state : null
	const scopesQuery = useQuery({
		queryKey: ['management', 'security', 'vault', 'scopes'],
		queryFn: () => client!.security.vault.scopes(),
		enabled: Boolean(client && vaultState),
		staleTime: 30_000,
	})
	const overview = securityQuery.data
	if (!overview) return null

	const authConfigured = Boolean(overview.managementAccess.provider)
	const scopeCount = scopesQuery.data?.length ?? 0

	return (
		<>
			<Badge
				component={RouterLinkAdapter}
				to="/security"
				size="xs"
				variant="light"
				color={authConfigured ? 'teal' : 'orange'}
				leftSection={<IconShieldCheck size={11} />}
				style={{ cursor: 'pointer', textDecoration: 'none' }}
			>
				{authConfigured ? m['home.authActive']({}, opts) : m['home.localRecovery']({}, opts)}
			</Badge>
			{vaultState && (
				<Badge
					component={RouterLinkAdapter}
					to={vaultEntry.href}
					size="xs"
					variant="light"
					color={vaultState.unlocked ? 'teal' : 'yellow'}
					leftSection={vaultState.unlocked ? <IconLockOpen size={11} /> : <IconLock size={11} />}
					style={{ cursor: 'pointer', textDecoration: 'none' }}
				>
					{vaultState.unlocked
						? scopeCount > 0
							? m['home.vaultUnlockedWithScopes']({ count: scopeCount }, opts)
							: m['home.vaultUnlocked']({}, opts)
						: scopeCount > 0
							? m['home.vaultLockedWithScopes']({ count: scopeCount }, opts)
							: m['home.vaultLocked']({}, opts)}
				</Badge>
			)}
		</>
	)
}

function PinnedAppsQuickStrip() {
	const locale = useOptionalAppLocale()
	const opts = { locale }
	const session = useOptionalWorkspaceSession()
	const snapshot = useWorkbenchTargetSnapshot(null)
	const shortcuts = useWorkbenchState(session!.workbench, () => session!.sidebarShortcuts())
	const validItems = useMemo(
		() =>
			shortcuts
				.map((shortcut) => ({
					id: sidebarShortcutId(shortcut),
					resolved: resolveWorkbenchEntryLink(shortcut, snapshot),
				}))
				.filter((item): item is { id: string; resolved: typeof item.resolved & { href: string } } =>
					Boolean(item.resolved.href && !item.resolved.unavailable),
				),
		[shortcuts, snapshot],
	)
	if (validItems.length === 0) return null
	return (
		<div className="plx-home__pinnedStrip" aria-label={m['home.pinnedApps']({}, opts)}>
			<Text size="xs" fw={650} c="dimmed" style={{ flexShrink: 0 }}>
				{m['home.pinnedApps']({}, opts)}
			</Text>
			<Group gap={6} wrap="wrap" style={{ flex: 1, minWidth: 0 }}>
				{validItems.map(({ id, resolved }) => (
					<Button
						key={id}
						component={RouterLinkAdapter}
						to={resolved.href}
						size="compact-xs"
						variant="default"
						leftSection={<WorkbenchEntryIcon icon={resolved.icon} icons={snapshot.layout?.icons} />}
					>
						{resolved.label}
					</Button>
				))}
			</Group>
			<Text
				component={RouterLinkAdapter}
				to="/apps"
				size="xs"
				className="plx-home__allLink"
				style={{ flexShrink: 0 }}
			>
				{m['home.manageApps']({}, opts)}
			</Text>
		</div>
	)
}

function OptionalRecentProblemLogs() {
	const client = useOptionalRuntimeManagementClient()
	if (!client) return null
	return <RecentProblemLogs />
}

/** Pull concise structured root-cause hints (plugin / error message / reason) from a log entry. */
export function extractLogDetail(line: RuntimeLogLine, primary = ''): string | null {
	const parts: string[] = []
	const props =
		line.props && typeof line.props === 'object' ? (line.props as Record<string, unknown>) : null
	const attributedPlugin = line.pluginLabel ?? line.pluginReference
	const pluginHint =
		attributedPlugin && (!line.name || !line.name.includes(attributedPlugin))
			? attributedPlugin
			: typeof props?.pluginName === 'string'
				? props.pluginName
				: typeof props?.target === 'string'
					? props.target
					: typeof props?.operation === 'string'
						? props.operation
						: null
	if (pluginHint && !primary.includes(pluginHint)) parts.push(pluginHint)

	const errObj =
		line.error && typeof line.error === 'object' ? (line.error as Record<string, unknown>) : null
	const errMessage =
		typeof line.error === 'string'
			? line.error
			: typeof errObj?.message === 'string'
				? errObj.message
				: typeof props?.reason === 'string'
					? props.reason
					: typeof props?.error === 'string'
						? props.error
						: null
	const normalizedError = errMessage ? oneLine(stripAnsi(errMessage)) : null
	if (normalizedError && !primary.includes(normalizedError)) parts.push(normalizedError)

	return parts.length > 0 ? parts.join(': ') : null
}

function RecentProblemLogs() {
	const locale = useOptionalAppLocale()
	const opts = { locale }
	const session = useOptionalWorkspaceSession()
	const { store, status } = useLogStream({
		streamId: 'default',
		filter: {},
		capacity: 300,
		historyLimit: 200,
	})
	const version = useSyncExternalStore(store.subscribe, store.getVersion, store.getVersion)
	const recentProblems = useMemo(() => {
		const out = []
		for (let i = store.length - 1; i >= 0 && out.length < 6; i--) {
			const line = store.get(i)
			if (!line) continue
			const bucket = bucketForLogLevel(line.level)
			if (bucket === 'error' || bucket === 'warning') {
				out.push({ line, bucket })
			}
		}
		return out
		// eslint-disable-next-line react-hooks/exhaustive-deps -- version tracks in-place buffer mutations
	}, [store, version])

	const counts = store.getLevelCounts?.() ?? { error: 0, warning: 0, info: 0, debug: 0 }

	return (
		<section aria-labelledby="plx-home-logs-title" className="plx-home__opsColumn">
			<div className="plx-home__sectionHeader">
				<div>
					<Text className="plx-home__sectionKicker">{m['home.recentIssuesKicker']({}, opts)}</Text>
					<Title id="plx-home-logs-title" order={2} className="plx-home__sectionTitle">
						{m['home.recentIssuesTitle']({}, opts)}
					</Title>
				</div>
				<Group gap="xs">
					{counts.error > 0 && (
						<Badge size="xs" variant="light" color="red">
							{m['logs.levelError']({}, opts)} {counts.error}
						</Badge>
					)}
					{counts.warning > 0 && (
						<Badge size="xs" variant="light" color="yellow">
							{m['logs.levelWarn']({}, opts)} {counts.warning}
						</Badge>
					)}
					{session && (
						<Button
							size="compact-xs"
							variant="subtle"
							color="gray"
							onClick={() => void session.toggleTool('console-logs').catch(() => {})}
						>
							{m['home.console']({}, { locale })}
						</Button>
					)}
					<Text
						component={RouterLinkAdapter}
						to="/logs?level=problems"
						size="xs"
						className="plx-home__allLink"
					>
						{m['home.recentIssuesViewAll']({}, opts)}
					</Text>
				</Group>
			</div>
			<div className="plx-home__attention">
				{status === 'loading' && store.length === 0 ? (
					<Group gap="xs" className="plx-home__attentionState" role="status">
						<Loader size={14} />
						<Text size="sm" c="dimmed">
							{m['home.recentIssuesLoading']({}, opts)}
						</Text>
					</Group>
				) : recentProblems.length === 0 ? (
					<Group gap="xs" className="plx-home__attentionState" data-tone="ok">
						<IconCircleCheck size={16} aria-hidden />
						<Text size="sm">{m['home.recentIssuesEmpty']({}, opts)}</Text>
					</Group>
				) : (
					<div className="plx-home__logSummaryList">
						{recentProblems.map(({ line, bucket }) => {
							const primary = oneLine(stripAnsi(messageToText(line)))
							const detail = extractLogDetail(line, primary)
							const summaryText = detail ? `${primary} — ${detail}` : primary
							return (
								<RouterLinkAdapter
									key={`${line.epoch}:${line.seq}`}
									to={buildLogsHref({
										level: 'problems',
										...(line.name ? { displayName: line.name } : {}),
									})}
									className="plx-home__logSummaryRow"
									title={summaryText}
								>
									<span className="plx-home__logLevelIcon" data-level={bucket}>
										{bucket === 'error' ? (
											<IconAlertCircle size={14} aria-hidden />
										) : (
											<IconAlertTriangle size={14} aria-hidden />
										)}
									</span>
									<Text size="xs" c="dimmed" ff="monospace" style={{ flexShrink: 0 }}>
										{formatTime(line.ts)}
									</Text>
									{line.name && (
										<Badge size="xs" variant="light" color="gray" style={{ flexShrink: 0 }}>
											{line.name}
										</Badge>
									)}
									<Text size="xs" ff="monospace" truncate style={{ flex: 1, minWidth: 0 }}>
										{summaryText}
									</Text>
								</RouterLinkAdapter>
							)
						})}
					</div>
				)}
			</div>
		</section>
	)
}

export function platformNotice(
	platform: PluxelPlatformSnapshot | undefined,
	locale: Locale = baseLocale,
): string | null {
	const opts = { locale }
	if (!platform) return null
	if (platform.runtime.name === 'workerd') {
		return m['home.platformWorkerd']({}, opts)
	}
	if (platform.runtime.name && platform.runtime.name !== 'node') {
		return m['home.platformNonNode']({ runtime: platform.runtime.name }, opts)
	}
	if (platform.deployment.provider === 'cloudflare_workers') {
		return m['home.platformCloudflare']({}, opts)
	}
	return null
}

type AttentionItem = Readonly<{ plugin: PluginStatusSnapshot; reason: PluginAttention }>
type DiagnosticGroup = Readonly<{
	label: string
	message: string
	plugins: readonly PluginStatusSnapshot[]
}>

function updateProblemTitle(
	outcome: 'failed' | 'restored-previous' | 'retained-previous' | 'applied-with-issues',
	locale: Locale,
): string {
	const opts = { locale }
	switch (outcome) {
		case 'failed':
			return m['home.updateProblemFailed']({}, opts)
		case 'restored-previous':
			return m['home.updateProblemRestored']({}, opts)
		case 'retained-previous':
			return m['home.updateProblemRetained']({}, opts)
		case 'applied-with-issues':
			return m['home.updateProblemAppliedWithIssues']({}, opts)
	}
}

/** Lists blocking issues first, then collapses identical non-blocking diagnostic notices into grouped rows. */
function AttentionPanel({
	items,
	diagnosticGroups,
	loading,
	error,
	hasSnapshot,
	pluginCount,
	onRetry,
}: {
	items: readonly AttentionItem[]
	diagnosticGroups: readonly DiagnosticGroup[]
	loading: boolean
	error?: string
	hasSnapshot: boolean
	pluginCount: number
	onRetry(): void
}) {
	const locale = useOptionalAppLocale()
	const opts = { locale }
	const session = useOptionalWorkspaceSession()
	const managementClient = useOptionalRuntimeManagementClient()
	const queryClient = useContext(QueryClientContext)
	const updates = useRuntimeUpdates()
	const update = updates.snapshot
	const [batchBusy, setBatchBusy] = useState(false)
	const [expandedDiag, setExpandedDiag] = useState<string | null>(null)

	// Inside WorkbenchShell, RuntimeUpdateBanner already surfaces HMR failures globally below the toolbar.
	const updateProblem =
		!session && update?.state === 'settled' && update.outcome !== 'applied' ? update : null
	const visible = items.slice(0, 8)
	const errors = items.filter((item) => item.reason.tone === 'error').length
	const recoverable = items.filter(
		({ plugin }) => plugin.availability === 'available' && Boolean(plugin.address),
	)

	const recoverAll = async () => {
		if (!managementClient || !queryClient || recoverable.length === 0) return
		setBatchBusy(true)
		try {
			const commands = recoverable.map(({ plugin }) => ({
				address: plugin.address,
				command: (plugin.lifecycleState === 'running' ? 'restart' : 'start') as 'start' | 'restart',
			}))
			const batch = await applyPluginLifecycleCommands(managementClient, queryClient, commands)
			if (batch.ok) {
				notifyAndRecord({
					title: m['home.recoveryTriggered']({}, { locale }),
					message: m['home.appliedToPlugins']({ count: recoverable.length }, { locale }),
					color: 'teal',
				})
			} else {
				const labelByKey = new Map(
					recoverable.map(({ plugin }) => [pluginNodeIndexKey(plugin.address), plugin.label.text]),
				)
				notifyAndRecord({
					...describePluginControlBatchFailure(
						'lifecycle',
						batch,
						(target) =>
							typeof target === 'string'
								? target
								: (labelByKey.get(pluginNodeIndexKey(target)) ?? target.definition.exportName),
						locale,
					),
					diagnosticText: JSON.stringify({ batch }, null, 2),
				})
			}
		} catch (err: unknown) {
			notifyAndRecord({
				title: m['plugin.lifecycleFailedTitle']({}, opts),
				message: runtimeErrorMessage(err, m['common.operationFailed']({}, opts)),
				color: 'red',
			})
		} finally {
			setBatchBusy(false)
		}
	}

	let body: ReactNode
	if (loading) {
		body = (
			<Group gap="xs" className="plx-home__attentionState" role="status">
				<Loader size={14} />
				<Text size="sm" c="dimmed">
					{m['home.loadingRuntimeStatus']({}, { locale })}
				</Text>
			</Group>
		)
	} else if (!hasSnapshot && error) {
		body = (
			<Alert
				color="red"
				icon={<IconAlertTriangle size={16} />}
				title={m['home.unableToReadRuntimeStatus']({}, { locale })}
			>
				<Group gap="sm" justify="space-between" wrap="nowrap">
					<Text size="sm">{error}</Text>
					<Button size="compact-sm" variant="light" color="red" onClick={onRetry}>
						{m['common.retry']({}, opts)}
					</Button>
				</Group>
			</Alert>
		)
	} else if (pluginCount === 0) {
		body = (
			<Text size="sm" c="dimmed" className="plx-home__attentionState">
				{m['home.noPluginsRegisteredYetIssues']({}, { locale })}
			</Text>
		)
	} else {
		body = (
			<div className="plx-home__attentionList">
				{visible.length === 0 ? (
					<Group gap="xs" className="plx-home__attentionState" data-tone="ok">
						<IconCircleCheck size={16} aria-hidden />
						<Text size="sm">{m['home.attentionAllGoodDesc']({ count: pluginCount }, opts)}</Text>
					</Group>
				) : (
					<>
						{visible.map(({ plugin, reason }) => (
							<div key={plugin.route} className="plx-home__attentionItem">
								<RouterLinkAdapter
									to={`/plugins/${plugin.route}`}
									className="plx-home__attentionRow"
									title={reason.message ?? undefined}
								>
									<span className="plx-home__statusDot" data-status={reason.tone} />
									<span className="plx-home__attentionName">{plugin.label.text}</span>
									<Badge
										size="sm"
										variant="light"
										color={reason.tone === 'error' ? 'red' : 'yellow'}
									>
										{reason.label}
									</Badge>
									<span className="plx-home__attentionMessage">
										{reason.message ?? m['home.desiredRunningWaitingToStart']({}, { locale })}
									</span>
									<IconArrowRight size={15} aria-hidden="true" />
								</RouterLinkAdapter>
								{managementClient && plugin.address ? (
									<PluginRowQuickActions plugin={plugin} />
								) : null}
							</div>
						))}
						{items.length > visible.length ? (
							<Text
								component={RouterLinkAdapter}
								to="/plugins?filter=attention"
								className="plx-home__attentionMore"
							>
								{m['home.morePluginsNeedAttentionOpen'](
									{ count: items.length - visible.length },
									{ locale },
								)}
							</Text>
						) : null}
					</>
				)}

				{/* Deduplicated collapsible non-blocking diagnostics (e.g. shared assembly/declaration notices) */}
				{diagnosticGroups.length > 0 && (
					<div className="plx-home__diagSection">
						{diagnosticGroups.map((group) => {
							const groupKey = `${group.label}::${group.message}`
							const isOpen = expandedDiag === groupKey
							return (
								<div key={groupKey} className="plx-home__diagGroup">
									<button
										type="button"
										className="plx-home__diagToggle"
										aria-expanded={isOpen}
										onClick={() => setExpandedDiag(isOpen ? null : groupKey)}
									>
										{isOpen ? (
											<IconChevronDown size={13} aria-hidden />
										) : (
											<IconChevronRight size={13} aria-hidden />
										)}
										<Badge size="xs" variant="light" color="yellow" style={{ flexShrink: 0 }}>
											{group.label}
										</Badge>
										<Text size="xs" fw={600} style={{ flexShrink: 0 }}>
											{m['home.plugins']({ count: group.plugins.length }, { locale })}
										</Text>
										<Text size="xs" c="dimmed" truncate style={{ flex: 1, minWidth: 0 }}>
											{group.message}
										</Text>
									</button>
									{isOpen && (
										<div className="plx-home__diagPlugins">
											{group.plugins.map((plugin) => (
												<RouterLinkAdapter
													key={plugin.route}
													to={`/plugins/${plugin.route}`}
													className="plx-home__diagPluginChip"
												>
													{plugin.label.text}
												</RouterLinkAdapter>
											))}
										</div>
									)}
								</div>
							)
						})}
					</div>
				)}
			</div>
		)
	}

	return (
		<section aria-labelledby="plx-home-attention-title" className="plx-home__opsColumn">
			<div className="plx-home__sectionHeader">
				<div>
					<Text className="plx-home__sectionKicker">{m['home.diagnostics']({}, { locale })}</Text>
					<Title id="plx-home-attention-title" order={2} className="plx-home__sectionTitle">
						{m['home.attentionTitle']({}, opts)}
					</Title>
				</div>
				<Group gap="xs" align="center">
					{items.length > 0 ? (
						<Text size="sm" c="dimmed">
							{errors > 0 ? m['home.errors']({ errors }, { locale }) : null}
							{errors > 0 && items.length > errors ? ' · ' : null}
							{items.length > errors
								? m['home.waiting']({ errors: items.length - errors }, { locale })
								: null}
						</Text>
					) : null}
					{managementClient && recoverable.length > 0 && (
						<Button
							size="compact-xs"
							variant="light"
							color="teal"
							loading={batchBusy}
							leftSection={<IconRotateClockwise size={12} />}
							onClick={() => void recoverAll()}
						>
							{recoverable.length === 1
								? m['home.retryOne']({}, opts)
								: m['home.retryAllCount']({ count: recoverable.length }, opts)}
						</Button>
					)}
				</Group>
			</div>
			<div className="plx-home__attention">
				{updateProblem ? (
					<Alert
						color="yellow"
						icon={<IconAlertTriangle size={16} />}
						title={updateProblemTitle(updateProblem.outcome, locale)}
						className="plx-home__updateProblem"
					>
						{updateProblem.error ? (
							<Text size="xs" ff="monospace" className="plx-home__updateError">
								{updateProblem.error.file ? `${updateProblem.error.file}\n` : ''}
								{updateProblem.error.message}
							</Text>
						) : (
							<Text size="xs">{m['home.checkTheHmrStatusControl']({}, { locale })}</Text>
						)}
					</Alert>
				) : null}
				{body}
			</div>
		</section>
	)
}

function PluginRowQuickActions({ plugin }: { plugin: PluginStatusSnapshot }) {
	const locale = useOptionalAppLocale()
	const opts = { locale }
	const management = useOptionalRuntimeManagementClient()
	const navigation = useOptionalWorkspaceNavigation()
	const queryClient = useContext(QueryClientContext)
	const [busy, setBusy] = useState(false)
	if (!management || !queryClient || !plugin.address) return null

	const isRunning = plugin.lifecycleState === 'running'
	const canControl = plugin.availability === 'available'
	const command = isRunning ? 'restart' : 'start'
	const actionLabel = isRunning
		? m['catalog.quickRestart']({}, opts)
		: m['catalog.quickStart']({}, opts)

	const runLifecycle = async () => {
		setBusy(true)
		try {
			await executePluginLifecycleCommand({
				management,
				queryClient,
				owner: plugin.address,
				label: plugin.label.text,
				command,
				locale,
			})
		} finally {
			setBusy(false)
		}
	}

	const openLogs = () => {
		if (!navigation) return
		openLogsTab(navigation, {
			plugin: plugin.address,
			pluginLabel: plugin.label.text,
			problemsOnly: true,
			locale,
		})
	}

	return (
		<div className="plx-home__attentionQuickActions">
			{canControl && (
				<Tooltip label={actionLabel}>
					<ActionIcon
						size="sm"
						variant="subtle"
						color={isRunning ? 'blue' : 'teal'}
						loading={busy}
						aria-label={`${plugin.label.text}: ${actionLabel}`}
						onClick={() => void runLifecycle()}
					>
						{isRunning ? <IconRotateClockwise size={14} /> : <IconPlayerPlay size={14} />}
					</ActionIcon>
				</Tooltip>
			)}
			{navigation && (
				<Tooltip label={m['home.openPluginLogs']({}, { locale })}>
					<ActionIcon
						size="sm"
						variant="subtle"
						color="gray"
						aria-label={`${plugin.label.text}: ${m['home.openPluginLogs']({}, { locale })}`}
						onClick={openLogs}
					>
						<IconTerminal2 size={14} />
					</ActionIcon>
				</Tooltip>
			)}
		</div>
	)
}
