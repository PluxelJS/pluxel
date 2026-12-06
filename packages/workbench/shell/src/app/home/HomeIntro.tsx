import { baseLocale, m, type Locale } from '#i18n'
import {
	ActionIcon,
	Alert,
	Badge,
	Button,
	Group,
	Loader,
	SimpleGrid,
	Skeleton,
	Stack,
	Text,
	TextInput,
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
	IconSearch,
	IconShieldCheck,
	IconTerminal2,
	IconTopologyStar3,
	IconX,
} from '@tabler/icons-react'
import { QueryClientContext, useQuery } from '@tanstack/react-query'
import { useWorkbenchState } from '@worksplit/react'
import { useContext, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react'
import type { RuntimeMeta } from '@pluxel/services/management/client'
import {
	runtimeErrorMessage,
	useOptionalRuntimeManagementClient,
	type RuntimeLogLine,
} from '../../runtime'
import { resolveWorkbenchEntryLink, sidebarShortcutId } from '../../workbench/entry-link'
import { buildPluginLogsHref } from '../../workbench/paths'
import { useWorkbenchTargetSnapshot } from '../../workbench/runtime'
import { useOptionalAppLocale } from '../frames/AppLocaleProvider'
import { formatTime, messageToText, oneLine, stripAnsi } from '../log_viewer/logFormatting'
import { bucketForLogLevel } from '../log_viewer/logStreamStore'
import { useLogStream } from '../log_viewer/useLogStream'
import { managementQueryKeys } from '../managementQuery'
import { notifyAndRecord } from '../notifications/notifyBridge'
import { buildLogsHref } from '../router/logsSearch'
import { RouterLinkAdapter } from '../router/RouterLinkAdapter'
import { describePluginLifecycleOutcome } from '../plugins/detail/controls/pluginControlModel'
import { describePluginControlBatchFailure } from '../plugins/pluginControlBatchPresentation'
import { usePluginOverview, type PluginStatusEntry } from '../plugins/pluginOverview'
import {
	isBlockingAttention,
	pluginAttention,
	type PluginAttention,
} from '../plugins/pluginOverviewModel'
import {
	applyPluginLifecycleCommand,
	applyPluginLifecycleCommands,
} from '../plugins/pluginStatusActions'
import { useRuntimeMeta } from '../product'
import { useRuntimeUpdates } from '../runtimeUpdates'
import { useOptionalWorkspaceNavigation } from '../workbench/context'
import { WorkbenchEntryIcon } from '../workbench/WorkbenchEntryIcon'
import { useOptionalWorkspaceSession } from '../workbench/workspaceContext'

type PluxelPlatformSnapshot = RuntimeMeta['platform']

export function HomeIntro() {
	const locale = useOptionalAppLocale()
	const opts = { locale }
	const isEn = locale === 'en'
	const overview = usePluginOverview()
	const runtimeMeta = useRuntimeMeta()
	const session = useOptionalWorkspaceSession()
	const platform = runtimeMeta?.platform
	const summary = overview.overview?.status.summary
	const statuses = useMemo(
		() => overview.overview?.status.statuses ?? [],
		[overview.overview?.status.statuses],
	)
	const [queueFilter, setQueueFilter] = useState('')
	const normalizedFilter = queueFilter.trim().toLowerCase()

	const filteredStatuses = useMemo(() => {
		if (!normalizedFilter) return statuses
		return statuses.filter(
			(plugin) =>
				plugin.label.toLowerCase().includes(normalizedFilter) ||
				plugin.route.toLowerCase().includes(normalizedFilter),
		)
	}, [normalizedFilter, statuses])

	const runningPlugins = filteredStatuses.filter((plugin) => plugin.lifecycleState === 'running')
	const stoppedPlugins = filteredStatuses.filter((plugin) => plugin.lifecycleState === 'stopped')

	const { blockingAttention, diagnosticGroups } = useMemo(() => {
		const blocking: AttentionItem[] = []
		const groupMap = new Map<
			string,
			{ label: string; message: string; plugins: PluginStatusEntry[] }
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
			to: '/plugins?filter=all',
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
							to="/security"
							variant="default"
							leftSection={<IconShieldCheck size={14} />}
						>
							{isEn ? 'Security & Vault' : '认证与密钥库'}
						</Button>
						{session ? (
							<Button
								size="xs"
								variant="default"
								leftSection={<IconTerminal2 size={14} />}
								onClick={() => void session.toggleTool('console-logs').catch(() => {})}
							>
								{isEn ? 'Live Console' : '底部日志'}
							</Button>
						) : (
							<Button
								size="xs"
								component={RouterLinkAdapter}
								to="/logs"
								variant="default"
								leftSection={<IconTerminal2 size={14} />}
							>
								{m['home.openLogs']({}, opts)}
							</Button>
						)}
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

			<section aria-labelledby="plx-home-queue-title">
				<div className="plx-home__sectionHeader">
					<div>
						<Text className="plx-home__sectionKicker">{m['home.queuesKicker']({}, opts)}</Text>
						<Title id="plx-home-queue-title" order={2} className="plx-home__sectionTitle">
							{m['home.queuesTitle']({}, opts)}
						</Title>
					</div>
					<Group gap="sm" wrap="wrap">
						{statuses.length > 6 && (
							<TextInput
								size="xs"
								value={queueFilter}
								onChange={(event) => setQueueFilter(event.currentTarget.value)}
								placeholder={m['home.queueFilterPlaceholder']({}, opts)}
								leftSection={<IconSearch size={13} />}
								rightSection={
									queueFilter ? (
										<button
											type="button"
											className="plx-configTocBar__clearBtn"
											aria-label={m['common.clear']({}, opts)}
											onClick={() => setQueueFilter('')}
										>
											<IconX size={12} />
										</button>
									) : undefined
								}
								w={200}
							/>
						)}
						<Text
							component={RouterLinkAdapter}
							to="/plugins"
							size="sm"
							className="plx-home__allLink"
						>
							{m['home.viewAllPlugins']({}, opts)}
						</Text>
					</Group>
				</div>

				<SimpleGrid cols={{ base: 1, sm: 2 }} spacing="sm" className="plx-home__pluginQueues">
					<PluginQueue
						title={m['home.queueStopped']({}, opts)}
						plugins={stoppedPlugins}
						empty={
							normalizedFilter
								? isEn
									? 'No matching stopped plugins'
									: '没有匹配的未运行插件'
								: m['home.queueEmptyStopped']({}, opts)
						}
						loading={loading}
						error={overview.hasSnapshot ? undefined : overview.error}
						defaultLimit={8}
					/>
					<PluginQueue
						title={m['home.queueRunning']({}, opts)}
						plugins={runningPlugins}
						empty={
							normalizedFilter
								? isEn
									? 'No matching running plugins'
									: '没有匹配的运行中插件'
								: m['home.queueEmptyRunning']({}, opts)
						}
						loading={loading}
						error={overview.hasSnapshot ? undefined : overview.error}
						defaultLimit={6}
					/>
				</SimpleGrid>
			</section>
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
	const isEn = locale === 'en'
	const client = useOptionalRuntimeManagementClient()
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

	const authConfigured = Boolean(overview.adminAccess.provider)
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
				{authConfigured
					? isEn
						? 'Auth active'
						: '认证已启用'
					: isEn
						? 'Local recovery'
						: '仅本机恢复'}
			</Badge>
			{vaultState && (
				<Badge
					component={RouterLinkAdapter}
					to="/security"
					size="xs"
					variant="light"
					color={vaultState.unlocked ? 'teal' : 'yellow'}
					leftSection={vaultState.unlocked ? <IconLockOpen size={11} /> : <IconLock size={11} />}
					style={{ cursor: 'pointer', textDecoration: 'none' }}
				>
					{vaultState.unlocked
						? isEn
							? `Vault unlocked${scopeCount > 0 ? ` · ${scopeCount}` : ''}`
							: `Vault 已解锁${scopeCount > 0 ? ` · ${scopeCount} 作用域` : ''}`
						: isEn
							? `Vault locked${scopeCount > 0 ? ` · ${scopeCount}` : ''}`
							: `Vault 未解锁${scopeCount > 0 ? ` · ${scopeCount} 作用域` : ''}`}
				</Badge>
			)}
		</>
	)
}

function PinnedAppsQuickStrip() {
	const locale = useOptionalAppLocale()
	const isEn = locale === 'en'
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
		<div className="plx-home__pinnedStrip" aria-label={isEn ? 'Pinned apps' : '常用应用'}>
			<Text size="xs" fw={650} c="dimmed" style={{ flexShrink: 0 }}>
				{isEn ? 'Pinned apps' : '常用应用'}
			</Text>
			<Group gap={6} wrap="wrap" style={{ flex: 1, minWidth: 0 }}>
				{validItems.map(({ id, resolved }) => (
					<Button
						key={id}
						component={RouterLinkAdapter}
						to={resolved.href}
						size="compact-xs"
						variant="default"
						leftSection={<WorkbenchEntryIcon icon={resolved.icon} />}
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
				{isEn ? 'Manage apps' : '管理应用'}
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
function extractLogDetail(line: RuntimeLogLine): string | null {
	const parts: string[] = []
	const props =
		line.props && typeof line.props === 'object' ? (line.props as Record<string, unknown>) : null
	const pluginHint =
		typeof props?.plugin === 'string'
			? props.plugin
			: typeof props?.pluginName === 'string'
				? props.pluginName
				: typeof props?.target === 'string'
					? props.target
					: typeof props?.operation === 'string'
						? props.operation
						: null
	if (pluginHint) parts.push(pluginHint)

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
	if (errMessage) parts.push(oneLine(stripAnsi(errMessage)))

	return parts.length > 0 ? parts.join(': ') : null
}

function RecentProblemLogs() {
	const locale = useOptionalAppLocale()
	const opts = { locale }
	const isEn = locale === 'en'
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
							{isEn ? 'Console' : '底栏'}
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
							const detail = extractLogDetail(line)
							const summaryText =
								detail && !primary.includes(detail) ? `${primary} — ${detail}` : primary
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

type AttentionItem = Readonly<{ plugin: PluginStatusEntry; reason: PluginAttention }>
type DiagnosticGroup = Readonly<{
	label: string
	message: string
	plugins: readonly PluginStatusEntry[]
}>

function updateProblemTitle(
	outcome: 'failed' | 'restored-previous' | 'retained-previous' | 'applied-with-issues',
	locale: Locale,
): string {
	if (locale === 'en') {
		switch (outcome) {
			case 'failed':
				return 'Latest runtime update failed; application stopped on failed revision'
			case 'restored-previous':
				return 'Latest runtime update failed; restored previous revision'
			case 'retained-previous':
				return 'Latest runtime update did not apply; still running previous revision'
			case 'applied-with-issues':
				return 'Latest runtime update applied, but some plugins failed to start'
		}
	}
	switch (outcome) {
		case 'failed':
			return '最近一次运行更新失败，应用已停止在失败版本'
		case 'restored-previous':
			return '最近一次运行更新失败，已恢复到上一版本'
		case 'retained-previous':
			return '最近一次运行更新未生效，仍在运行上一版本'
		case 'applied-with-issues':
			return '最近一次运行更新已应用，但部分插件未能启动'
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
	const isEn = locale === 'en'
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
					title: isEn ? 'Recovery triggered' : '已触发插件恢复',
					message: isEn
						? `Applied to ${recoverable.length} plugins.`
						: `已对 ${recoverable.length} 个异常插件执行启动/重启。`,
					color: 'teal',
				})
			} else {
				const labelByKey = new Map(
					recoverable.map(({ plugin }) => [pluginNodeIndexKey(plugin.address), plugin.label]),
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
					{isEn ? 'Loading runtime status…' : '正在读取运行状态…'}
				</Text>
			</Group>
		)
	} else if (!hasSnapshot && error) {
		body = (
			<Alert
				color="red"
				icon={<IconAlertTriangle size={16} />}
				title={isEn ? 'Unable to read runtime status' : '无法读取运行状态'}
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
				{isEn
					? 'No plugins registered yet. Issues requiring action will appear here once plugins are added.'
					: '尚未注册插件。在插件工作台中添加插件后，这里会显示需要处理的问题。'}
			</Text>
		)
	} else {
		body = (
			<div className="plx-home__attentionList">
				{visible.length === 0 ? (
					<Group gap="xs" className="plx-home__attentionState" data-tone="ok">
						<IconCircleCheck size={16} aria-hidden />
						<Text size="sm">
							{isEn
								? m['home.attentionAllGoodDesc']({ count: pluginCount }, opts)
								: `${pluginCount} 个插件的运行状态与期望一致，没有需要处理的问题。`}
						</Text>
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
									<span className="plx-home__attentionName">{plugin.label}</span>
									<Badge
										size="sm"
										variant="light"
										color={reason.tone === 'error' ? 'red' : 'yellow'}
									>
										{reason.label}
									</Badge>
									<span className="plx-home__attentionMessage">
										{reason.message ??
											(isEn ? 'Desired running, waiting to start' : '期望运行，正在等待启动')}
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
								{isEn
									? `${items.length - visible.length} more plugins need attention — open Plugins`
									: `还有 ${items.length - visible.length} 个插件需要关注，在插件工作台查看`}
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
											{isEn
												? `${group.plugins.length} plugins`
												: `${group.plugins.length} 个插件受影响`}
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
													{plugin.label}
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
					<Text className="plx-home__sectionKicker">{isEn ? 'Diagnostics' : '诊断'}</Text>
					<Title id="plx-home-attention-title" order={2} className="plx-home__sectionTitle">
						{m['home.attentionTitle']({}, opts)}
					</Title>
				</div>
				<Group gap="xs" align="center">
					{items.length > 0 ? (
						<Text size="sm" c="dimmed">
							{errors > 0 ? (isEn ? `${errors} errors` : `${errors} 个异常`) : null}
							{errors > 0 && items.length > errors ? ' · ' : null}
							{items.length > errors
								? isEn
									? `${items.length - errors} waiting`
									: `${items.length - errors} 个等待启动`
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
							{isEn
								? recoverable.length === 1
									? 'Retry'
									: `Retry all (${recoverable.length})`
								: recoverable.length === 1
									? '重试启动'
									: `一键重试 (${recoverable.length})`}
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
							<Text size="xs">
								{isEn
									? 'Check the HMR status control in the toolbar for phase details.'
									: '工具栏中的 HMR 状态提供本次更新的阶段与详情。'}
							</Text>
						)}
					</Alert>
				) : null}
				{body}
			</div>
		</section>
	)
}

function PluginRowQuickActions({ plugin }: { plugin: PluginStatusEntry }) {
	const locale = useOptionalAppLocale()
	const opts = { locale }
	const isEn = locale === 'en'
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
			const batch = await applyPluginLifecycleCommand(
				management,
				queryClient,
				plugin.address,
				command,
			)
			if (batch.ok === false) {
				const result = batch.results[0]
				notifyAndRecord({
					...(batch.status === 'applied-with-issues' &&
					result?.ok === false &&
					result.code === 'lifecycle_failed'
						? describePluginLifecycleOutcome(plugin.label, command, result, locale)
						: describePluginControlBatchFailure('lifecycle', batch, () => plugin.label, locale)),
					diagnosticText: JSON.stringify({ command, batch }, null, 2),
				})
			} else {
				notifyAndRecord({
					...describePluginLifecycleOutcome(plugin.label, command, batch.results[0]!, locale),
					diagnosticText: JSON.stringify({ command, batch }, null, 2),
				})
			}
		} catch (error: unknown) {
			notifyAndRecord({
				title: m['plugin.lifecycleFailedTitle']({}, opts),
				message: runtimeErrorMessage(error, m['common.operationFailed']({}, opts)),
				color: 'red',
			})
		} finally {
			setBusy(false)
		}
	}

	const openLogs = () => {
		if (!navigation) return
		const base = buildPluginLogsHref(plugin.address)
		navigation.openTab({
			path: `${base}${base.includes('?') ? '&' : '?'}level=problems`,
			title: m['plugin.logsTabTitle']({ label: plugin.label }, opts),
		})
	}

	return (
		<div className="plx-home__attentionQuickActions">
			{canControl && (
				<Tooltip label={actionLabel}>
					<ActionIcon
						size="xs"
						variant="subtle"
						color={isRunning ? 'blue' : 'teal'}
						loading={busy}
						aria-label={`${plugin.label}: ${actionLabel}`}
						onClick={() => void runLifecycle()}
					>
						{isRunning ? <IconRotateClockwise size={13} /> : <IconPlayerPlay size={13} />}
					</ActionIcon>
				</Tooltip>
			)}
			{navigation && (
				<Tooltip label={isEn ? 'Open plugin logs' : '查看插件日志'}>
					<ActionIcon
						size="xs"
						variant="subtle"
						color="gray"
						aria-label={`${plugin.label}: ${isEn ? 'Open plugin logs' : '查看插件日志'}`}
						onClick={openLogs}
					>
						<IconTerminal2 size={13} />
					</ActionIcon>
				</Tooltip>
			)}
		</div>
	)
}

function PluginQueue({
	empty,
	error,
	loading,
	plugins,
	title,
	defaultLimit = 8,
}: {
	empty: string
	error?: string
	loading: boolean
	plugins: readonly PluginStatusEntry[]
	title: string
	defaultLimit?: number
}) {
	const locale = useOptionalAppLocale()
	const opts = { locale }
	const isEn = locale === 'en'
	const managementClient = useOptionalRuntimeManagementClient()
	const [expanded, setExpanded] = useState(false)
	const hasOverflow = plugins.length > defaultLimit
	const visiblePlugins = expanded ? plugins : plugins.slice(0, defaultLimit)
	const hiddenCount = plugins.length - visiblePlugins.length
	const message = loading
		? isEn
			? 'Loading runtime status…'
			: '正在读取运行状态…'
		: error
			? isEn
				? 'Runtime backend temporarily unavailable'
				: '运行后端暂时不可用'
			: empty

	return (
		<div className="plx-home__queue">
			<div className="plx-home__queueHeader">
				<Text fw={700} size="sm">
					{title}
				</Text>
				<Text size="xs" c="dimmed">
					{isEn ? `${plugins.length}` : `${plugins.length} 个`}
				</Text>
			</div>
			<div className="plx-home__queueBody">
				{visiblePlugins.length > 0 ? (
					<Stack gap={0}>
						{visiblePlugins.map((plugin) => (
							<div key={plugin.route} className="plx-home__attentionItem">
								<RouterLinkAdapter to={`/plugins/${plugin.route}`} className="plx-home__queueRow">
									<span
										className="plx-home__statusDot"
										data-status={
											plugin.availability === 'unavailable'
												? 'unavailable'
												: plugin.lifecycleState === 'running'
													? 'running'
													: plugin.desiredState === 'running'
														? 'pending'
														: 'stopped'
										}
									/>
									<span className="plx-home__queueName">{plugin.label}</span>
									<span className="plx-home__queueStatus">
										{plugin.availability === 'unavailable'
											? m['catalog.statusUnavailable']({}, opts)
											: plugin.lifecycleState === 'running'
												? m['catalog.statusRunning']({}, opts)
												: plugin.desiredState === 'running'
													? m['catalog.rowWaiting']({}, opts)
													: m['catalog.statusStopped']({}, opts)}
									</span>
									<IconArrowRight size={14} aria-hidden="true" />
								</RouterLinkAdapter>
								{managementClient && plugin.address ? (
									<PluginRowQuickActions plugin={plugin} />
								) : null}
							</div>
						))}
						{hasOverflow && (
							<button
								type="button"
								className="plx-home__queueToggle"
								onClick={() => setExpanded((value) => !value)}
							>
								{expanded
									? isEn
										? 'Show less'
										: '收起队列'
									: isEn
										? `Show ${hiddenCount} more`
										: `展开其余 ${hiddenCount} 个`}
							</button>
						)}
					</Stack>
				) : (
					<Text className="plx-home__queueEmpty">{message}</Text>
				)}
			</div>
		</div>
	)
}
