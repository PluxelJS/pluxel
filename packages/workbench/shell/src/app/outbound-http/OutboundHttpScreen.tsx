import { m } from '#i18n'
import {
	Alert,
	Anchor,
	Badge,
	DEFAULT_THEME,
	Grid,
	Group,
	Loader,
	Paper,
	SegmentedControl,
	Stack,
	Table,
	Text,
	TextInput,
	Title,
} from '@mantine/core'
import { formatPluginNodeReference, pluginNodeIndexKey, type PluginNodeAddress } from '@pluxel/core'
import { OUTBOUND_HTTP_LOG_STREAM_ID } from '@pluxel/core/logging/protocol'
import type { OutboundHttpActivity } from '@pluxel/services/management/protocol'
import { IconSearch, IconX } from '@tabler/icons-react'
import { useQuery } from '@tanstack/react-query'
import { memo, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { ErrorState } from '../../components'
import { runtimeErrorMessage, useRuntimeManagementClient } from '../../runtime'
import { useOptionalAppLocale } from '../frames/AppLocaleProvider'
import { LogRow } from '../log_viewer/LogRow'
import { useLogStream } from '../log_viewer/useLogStream'
import { managementQueryKeys } from '../managementQuery'
import { usePluginOverview } from '../plugins/pluginOverview'
import { RouterLinkAdapter } from '../router/RouterLinkAdapter'
import { RefreshAction } from '../workbench/RefreshAction'
import {
	buildOutboundHttpActivityHref,
	buildOutboundHttpLogsHref,
	buildOutboundHttpNodeHref,
	OUTBOUND_HTTP_DEFAULTS_PATH,
	OUTBOUND_HTTP_PATH,
} from './paths'

const wrapText = { overflowWrap: 'anywhere' } as const
const activityBreakpoints = { ...DEFAULT_THEME.breakpoints, lg: '1160px' }

export function OutboundHttpScreen({ owner }: { owner?: PluginNodeAddress }) {
	const locale = useOptionalAppLocale()
	const opts = { locale }
	const management = useRuntimeManagementClient()
	const { overview } = usePluginOverview()
	const [search, setSearch] = useState('')
	const [outcomeFilter, setOutcomeFilter] = useState<'all' | 'issues'>('all')
	const labels = useMemo(() => {
		const nodes = (overview?.status.statuses ?? []).map(({ address, label }) => ({
			address,
			label: address.variant === 'fork' ? `${label} · ${address.forkId}` : label,
		}))
		const seen = new Set<string>()
		const repeated = new Set<string>()
		for (const { label } of nodes) {
			if (seen.has(label)) repeated.add(label)
			seen.add(label)
		}
		return new Map(
			nodes.map(({ address, label }) => [
				pluginNodeIndexKey(address),
				repeated.has(label) ? `${label} · ${formatPluginNodeReference(address)}` : label,
			]),
		)
	}, [overview])
	const query = useQuery({
		queryKey: managementQueryKeys.outboundHttpScope(null),
		queryFn: () => management.outboundHttp.get(null),
	})
	const snapshot = query.data
	const records = snapshot?.managed ? snapshot.records : undefined
	const hasRequestLogs = records === 'requests'
	const logs = useLogStream({
		streamId: OUTBOUND_HTTP_LOG_STREAM_ID,
		filter: { plugin: owner },
		capacity: 12,
		historyLimit: 12,
		enabled: hasRequestLogs,
	})
	const version = useSyncExternalStore(
		logs.store.subscribe,
		logs.store.getVersion,
		logs.store.getVersion,
	)
	const refreshTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
	const { refetch } = query
	useEffect(() => {
		if (!hasRequestLogs || !logs.meta || refreshTimer.current !== undefined) return
		refreshTimer.current = setTimeout(() => {
			refreshTimer.current = undefined
			void refetch()
		}, 500)
	}, [hasRequestLogs, version, logs.meta, refetch])
	useEffect(
		() => () => {
			clearTimeout(refreshTimer.current)
			refreshTimer.current = undefined
		},
		[hasRequestLogs],
	)
	const ownerKey = owner ? pluginNodeIndexKey(owner) : undefined
	const scopedActivity = useMemo(() => {
		const items = snapshot?.managed ? snapshot.activity : []
		return ownerKey ? items.filter((item) => pluginNodeIndexKey(item.owner) === ownerKey) : items
	}, [snapshot, ownerKey])

	const normalizedSearch = search.trim().toLowerCase()
	const filteredActivity = useMemo(() => {
		return scopedActivity.filter((item) => {
			if (
				outcomeFilter === 'issues' &&
				item.failed === 0 &&
				item.denied === 0 &&
				item.lastOutcome === 'response'
			) {
				return false
			}
			if (!normalizedSearch) return true
			const key = pluginNodeIndexKey(item.owner)
			const label = (labels.get(key) ?? formatPluginNodeReference(item.owner)).toLowerCase()
			return (
				label.includes(normalizedSearch) ||
				item.lastOrigin.toLowerCase().includes(normalizedSearch) ||
				(item.lastCode?.toLowerCase().includes(normalizedSearch) ?? false)
			)
		})
	}, [labels, normalizedSearch, outcomeFilter, scopedActivity])

	const refresh = (
		<RefreshAction
			label={m['outbound.refreshOverview']({}, opts)}
			loading={query.isFetching}
			onClick={() => {
				void refetch()
				if (hasRequestLogs && logs.error) logs.retry()
			}}
		/>
	)

	return (
		<Stack gap="md" miw={0}>
			{owner && (
				<Group gap="xs">
					<Text size="sm" fw={600} style={wrapText}>
						{(ownerKey && labels.get(ownerKey)) ?? formatPluginNodeReference(owner)}
					</Text>
					{snapshot?.managed && (
						<Anchor component={RouterLinkAdapter} to={buildOutboundHttpNodeHref(owner)} size="xs">
							{m['outbound.nodeSettings']({}, opts)}
						</Anchor>
					)}
					<Anchor component={RouterLinkAdapter} to={OUTBOUND_HTTP_PATH} size="xs">
						{m['outbound.allNodes']({}, opts)}
					</Anchor>
				</Group>
			)}
			{snapshot ? (
				<>
					{query.isRefetchError && (
						<Alert color="red" title={m['outbound.refreshFailed']({}, opts)}>
							{runtimeErrorMessage(query.error)}
						</Alert>
					)}
					{snapshot.managed && !owner && (
						<Paper
							withBorder
							px="md"
							py="xs"
							radius="md"
							style={{ background: 'var(--plx-raised)' }}
						>
							<Group justify="space-between" align="center" gap="sm" wrap="wrap">
								<Group gap="xs" wrap="wrap">
									<Text size="xs" fw={650} c="dimmed">
										{locale === 'en' ? 'Host defaults' : '宿主默认策略'}
									</Text>
									<Badge
										size="xs"
										variant="light"
										color={snapshot.effective.proxyUrl ? 'blue' : 'gray'}
									>
										{snapshot.effective.proxyUrl
											? `${locale === 'en' ? 'Proxy' : '代理'}: ${snapshot.effective.proxyUrl}`
											: locale === 'en'
												? 'Direct'
												: '直连'}
									</Badge>
									{typeof snapshot.effective.timeoutMs === 'number' && (
										<Badge size="xs" variant="light" color="gray">
											{locale === 'en'
												? `Timeout ${snapshot.effective.timeoutMs} ms`
												: `超时 ${snapshot.effective.timeoutMs} ms`}
										</Badge>
									)}
									<Badge
										size="xs"
										variant="light"
										color={
											snapshot.effective.allowedOrigins === undefined
												? 'gray'
												: snapshot.effective.allowedOrigins.length === 0
													? 'red'
													: 'teal'
										}
									>
										{snapshot.effective.allowedOrigins === undefined
											? locale === 'en'
												? 'All origins allowed'
												: '未限制目标域名'
											: snapshot.effective.allowedOrigins.length === 0
												? locale === 'en'
													? 'All origins denied'
													: '禁止全部出站目标'
												: locale === 'en'
													? `${snapshot.effective.allowedOrigins.length} allowed origins`
													: `${snapshot.effective.allowedOrigins.length} 条允许目标`}
									</Badge>
									{snapshot.effective.headers &&
										Object.keys(snapshot.effective.headers).length > 0 && (
											<Badge size="xs" variant="outline" color="gray">
												{locale === 'en'
													? `${Object.keys(snapshot.effective.headers).length} default headers`
													: `${Object.keys(snapshot.effective.headers).length} 项默认请求头`}
											</Badge>
										)}
								</Group>
								<Anchor component={RouterLinkAdapter} to={OUTBOUND_HTTP_DEFAULTS_PATH} size="xs">
									{locale === 'en' ? 'Edit defaults' : '编辑默认策略'}
								</Anchor>
							</Group>
						</Paper>
					)}
					{!snapshot.managed || records === 'off' ? (
						<Group gap="sm">
							<Text size="sm" c="dimmed">
								{snapshot.managed
									? m['outbound.recordsOff']({}, opts)
									: m['outbound.unmanaged']({}, opts)}
							</Text>
							{refresh}
						</Group>
					) : (
						<Grid type="container" breakpoints={activityBreakpoints} gap="md">
							<Grid.Col span={hasRequestLogs ? { base: 12, lg: 7 } : 12}>
								<Paper
									withBorder
									p="md"
									component="section"
									aria-label={m['outbound.nodesTitle']({}, opts)}
								>
									<Stack gap="xs">
										<Group gap="xs" justify="space-between" wrap="wrap">
											<Group gap="xs">
												<Title order={2} size="h4">
													{m['outbound.nodesTitle']({}, opts)}
												</Title>
												<Text size="xs" c="dimmed">
													{m['outbound.nodesCount']({ count: filteredActivity.length }, opts)}
												</Text>
												{refresh}
											</Group>
											{scopedActivity.length > 0 && (
												<Group gap="xs" wrap="wrap">
													<SegmentedControl
														size="xs"
														value={outcomeFilter}
														onChange={(v) => setOutcomeFilter(v as 'all' | 'issues')}
														data={[
															{ value: 'all', label: m['outbound.filterAll']({}, opts) },
															{ value: 'issues', label: m['outbound.filterIssues']({}, opts) },
														]}
													/>
													<TextInput
														size="xs"
														w={180}
														value={search}
														onChange={(e) => setSearch(e.currentTarget.value)}
														placeholder={m['outbound.filterSearchPlaceholder']({}, opts)}
														leftSection={<IconSearch size={13} />}
														rightSection={
															search ? (
																<button
																	type="button"
																	className="plx-configTocBar__clearBtn"
																	aria-label={m['common.clear']({}, opts)}
																	onClick={() => setSearch('')}
																>
																	<IconX size={12} />
																</button>
															) : undefined
														}
													/>
												</Group>
											)}
										</Group>
										<OutboundActivity
											activity={filteredActivity}
											totalCount={scopedActivity.length}
											labels={labels}
											filtered={owner !== undefined}
											hasRequestLogs={hasRequestLogs}
										/>
									</Stack>
								</Paper>
							</Grid.Col>
							{hasRequestLogs && (
								<Grid.Col span={{ base: 12, lg: 5 }}>
									<RecentOutboundRequests logs={logs} owner={owner} />
								</Grid.Col>
							)}
						</Grid>
					)}
				</>
			) : query.isPending ? (
				<Group role="status">
					<Loader size="sm" />
					<Text size="sm" c="dimmed">
						{m['outbound.loadingActivity']({}, opts)}
					</Text>
				</Group>
			) : (
				<ErrorState
					title={m['outbound.unavailableActivity']({}, opts)}
					message={runtimeErrorMessage(query.error)}
					onRetry={() => void refetch()}
				/>
			)}
		</Stack>
	)
}

function RecentOutboundRequests({
	logs,
	owner,
}: {
	logs: ReturnType<typeof useLogStream>
	owner?: PluginNodeAddress
}) {
	const locale = useOptionalAppLocale()
	const opts = { locale }
	return (
		<Paper withBorder p="md" component="section" aria-label={m['outbound.recentTitle']({}, opts)}>
			<Stack gap="xs">
				<Group gap="xs">
					<Title order={2} size="h4">
						{m['outbound.recentTitle']({}, opts)}
					</Title>
					{logs.status === 'live' && (
						<Text size="xs" c="dimmed">
							{m['outbound.liveUpdating']({}, opts)}
						</Text>
					)}
					<Anchor component={RouterLinkAdapter} to={buildOutboundHttpLogsHref(owner)} size="xs">
						{m['outbound.fullLogs']({}, opts)}
					</Anchor>
				</Group>
				{logs.error ? (
					<ErrorState
						title={m['outbound.logsLoadFailed']({}, opts)}
						message={logs.error}
						onRetry={logs.retry}
					/>
				) : logs.store.length === 0 ? (
					<Text size="sm" c="dimmed" role="status">
						{logs.status === 'loading'
							? m['outbound.logsLoading']({}, opts)
							: m['outbound.logsEmpty']({}, opts)}
					</Text>
				) : (
					<ol style={{ listStyle: 'none', margin: 0, padding: 0 }}>
						{logs.store
							.toArray()
							.toReversed()
							.map((line, index) => (
								<li key={`${line.epoch}:${line.seq}`}>
									<LogRow
										line={line}
										preview
										showName={!owner}
										striped={index % 2 === 1}
										ansi={false}
									/>
								</li>
							))}
					</ol>
				)}
			</Stack>
		</Paper>
	)
}

const OutboundActivity = memo(function OutboundActivity({
	activity,
	totalCount,
	labels,
	filtered,
	hasRequestLogs,
}: {
	activity: readonly OutboundHttpActivity[]
	totalCount: number
	labels: ReadonlyMap<string, string>
	filtered: boolean
	hasRequestLogs: boolean
}) {
	const locale = useOptionalAppLocale()
	const opts = { locale }
	const isEn = locale === 'en'
	const dateTime = useMemo(
		() => new Intl.DateTimeFormat(locale, { dateStyle: 'short', timeStyle: 'medium' }),
		[locale],
	)
	const activityOutcome = {
		response: m['outbound.outcomeResponse']({}, opts),
		failed: m['outbound.outcomeFailed']({}, opts),
		denied: m['outbound.outcomeDenied']({}, opts),
	} as const
	const items = [...activity].sort((a, b) => b.lastAttemptAt - a.lastAttemptAt)
	return items.length === 0 ? (
		<Text size="sm" c="dimmed">
			{totalCount > 0
				? m['outbound.emptyFilteredActivity']({}, opts)
				: filtered
					? isEn
						? 'No managed outbound requests recorded for this node in the current session.'
						: '本次宿主运行尚未记录到此节点的受管请求。'
					: isEn
						? 'Waiting for requests made via ctx.wretch or ctx.fetch in this session.'
						: '等待本次运行中经 ctx.wretch 或 ctx.fetch 发出的请求。'}
		</Text>
	) : (
		<Table.ScrollContainer minWidth={640}>
			<Table verticalSpacing="xs">
				<Table.Thead>
					<Table.Tr>
						<Table.Th>{isEn ? 'Plugin Node' : '插件节点'}</Table.Th>
						<Table.Th>{isEn ? 'Last Request' : '最近请求'}</Table.Th>
						<Table.Th>{isEn ? 'Target Origin' : '目标 origin'}</Table.Th>
						<Table.Th>{m['outbound.colOutcome']({}, opts)}</Table.Th>
						<Table.Th>{isEn ? 'OK' : '响应'}</Table.Th>
						<Table.Th>{isEn ? 'Failed' : '失败'}</Table.Th>
						<Table.Th>{isEn ? 'Denied' : '拒绝'}</Table.Th>
					</Table.Tr>
				</Table.Thead>
				<Table.Tbody>
					{items.map((item) => {
						const key = pluginNodeIndexKey(item.owner)
						const reference = formatPluginNodeReference(item.owner)
						return (
							<Table.Tr key={key}>
								<Table.Td>
									<Text size="sm" title={reference} style={wrapText}>
										{labels.get(key) ?? reference}
									</Text>
									{!filtered && (
										<Group gap="xs" wrap="nowrap">
											<Anchor
												component={RouterLinkAdapter}
												to={buildOutboundHttpNodeHref(item.owner)}
												size="xs"
											>
												{m['outbound.nodeSettings']({}, opts)}
											</Anchor>
											<Anchor
												component={RouterLinkAdapter}
												to={buildOutboundHttpActivityHref(item.owner)}
												size="xs"
											>
												{hasRequestLogs
													? isEn
														? 'Logs'
														: '联网记录'
													: isEn
														? 'Summary'
														: '联网摘要'}
											</Anchor>
										</Group>
									)}
								</Table.Td>
								<Table.Td>{dateTime.format(item.lastAttemptAt)}</Table.Td>
								<Table.Td style={wrapText}>{item.lastOrigin}</Table.Td>
								<Table.Td>
									<Badge
										size="xs"
										variant="light"
										color={
											item.lastOutcome === 'response'
												? 'green'
												: item.lastOutcome === 'denied'
													? 'orange'
													: 'red'
										}
									>
										{activityOutcome[item.lastOutcome]}
										{item.lastStatus === undefined ? '' : ` ${item.lastStatus}`}
									</Badge>
									{item.lastCode && (
										<Text size="xs" c="dimmed" style={wrapText}>
											{item.lastCode}
										</Text>
									)}
								</Table.Td>
								<Table.Td>{item.received.toLocaleString(locale)}</Table.Td>
								<Table.Td>{item.failed.toLocaleString(locale)}</Table.Td>
								<Table.Td>{item.denied.toLocaleString(locale)}</Table.Td>
							</Table.Tr>
						)
					})}
				</Table.Tbody>
			</Table>
		</Table.ScrollContainer>
	)
})
