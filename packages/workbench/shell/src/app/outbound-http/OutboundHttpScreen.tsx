import { m } from '#i18n/messages'
import {
	Alert,
	Anchor,
	Badge,
	DEFAULT_THEME,
	Grid,
	Group,
	Loader,
	Paper,
	Stack,
	Table,
	Text,
	Title,
} from '@mantine/core'
import { formatPluginNodeReference, pluginNodeIndexKey, type PluginNodeAddress } from '@pluxel/core'
import { OUTBOUND_HTTP_LOG_STREAM_ID } from '@pluxel/core/logging/protocol'
import type { OutboundHttpActivity } from '@pluxel/services/management/protocol'
import { useQuery } from '@tanstack/react-query'
import { memo, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { ErrorState, TableFilterBar } from '../../components'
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
	const [retrySignal, setRetrySignal] = useState(0)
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
	const { refetch } = query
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
				if (hasRequestLogs) setRetrySignal((n) => n + 1)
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
										{m['outbound.hostDefaults']({}, { locale })}
									</Text>
									<Badge
										size="xs"
										variant="light"
										color={snapshot.effective.proxyUrl ? 'blue' : 'gray'}
									>
										{snapshot.effective.proxyUrl
											? `${m['outbound.proxy']({}, { locale })}: ${snapshot.effective.proxyUrl}`
											: m['outbound.direct']({}, { locale })}
									</Badge>
									{typeof snapshot.effective.timeoutMs === 'number' && (
										<Badge size="xs" variant="light" color="gray">
											{m['outbound.timeoutMs'](
												{ timeoutMs: snapshot.effective.timeoutMs },
												{ locale },
											)}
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
											? m['outbound.allOriginsAllowed']({}, { locale })
											: snapshot.effective.allowedOrigins.length === 0
												? m['outbound.allOriginsDenied']({}, { locale })
												: m['outbound.allowedOrigins'](
														{ count: snapshot.effective.allowedOrigins.length },
														{ locale },
													)}
									</Badge>
									{snapshot.effective.headers &&
										Object.keys(snapshot.effective.headers).length > 0 && (
											<Badge size="xs" variant="outline" color="gray">
												{m['outbound.defaultHeaders2'](
													{ count: Object.keys(snapshot.effective.headers).length },
													{ locale },
												)}
											</Badge>
										)}
								</Group>
								<Anchor component={RouterLinkAdapter} to={OUTBOUND_HTTP_DEFAULTS_PATH} size="xs">
									{m['outbound.editDefaults']({}, { locale })}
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
												<TableFilterBar
													filterValue={outcomeFilter}
													onFilterChange={setOutcomeFilter}
													filterOptions={[
														{ value: 'all', label: m['outbound.filterAll']({}, opts) },
														{ value: 'issues', label: m['outbound.filterIssues']({}, opts) },
													]}
													searchValue={search}
													onSearchChange={setSearch}
													searchPlaceholder={m['outbound.filterSearchPlaceholder']({}, opts)}
													searchWidth={180}
												/>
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
									<RecentOutboundRequests
										owner={owner}
										retrySignal={retrySignal}
										onActivityUpdate={() => void refetch()}
									/>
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
	owner,
	retrySignal,
	onActivityUpdate,
}: {
	owner?: PluginNodeAddress
	retrySignal: number
	onActivityUpdate: () => void
}) {
	const locale = useOptionalAppLocale()
	const opts = { locale }
	const logs = useLogStream({
		streamId: OUTBOUND_HTTP_LOG_STREAM_ID,
		filter: { plugin: owner },
		capacity: 12,
		historyLimit: 12,
	})
	const retryRef = useRef(logs.retry)
	retryRef.current = logs.retry
	const hasErrorRef = useRef(Boolean(logs.error))
	hasErrorRef.current = Boolean(logs.error)
	useEffect(() => {
		if (retrySignal > 0 && hasErrorRef.current) retryRef.current()
	}, [retrySignal])
	const version = useSyncExternalStore(
		logs.store.subscribe,
		logs.store.getVersion,
		logs.store.getVersion,
	)
	const refreshTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
	const onActivityUpdateRef = useRef(onActivityUpdate)
	onActivityUpdateRef.current = onActivityUpdate
	useEffect(() => {
		if (!logs.meta || refreshTimer.current !== undefined) return
		refreshTimer.current = setTimeout(() => {
			refreshTimer.current = undefined
			onActivityUpdateRef.current()
		}, 500)
	}, [version, logs.meta])
	useEffect(
		() => () => {
			clearTimeout(refreshTimer.current)
			refreshTimer.current = undefined
		},
		[],
	)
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
					? m['outbound.noManagedOutboundRequestsRecorded']({}, { locale })
					: m['outbound.waitingForRequestsMadeVia']({}, { locale })}
		</Text>
	) : (
		<Table.ScrollContainer minWidth={640}>
			<Table verticalSpacing="xs">
				<Table.Thead>
					<Table.Tr>
						<Table.Th>{m['outbound.pluginNode']({}, { locale })}</Table.Th>
						<Table.Th>{m['outbound.lastRequest']({}, { locale })}</Table.Th>
						<Table.Th>{m['outbound.targetOrigin']({}, { locale })}</Table.Th>
						<Table.Th>{m['outbound.colOutcome']({}, opts)}</Table.Th>
						<Table.Th>{m['outbound.ok']({}, { locale })}</Table.Th>
						<Table.Th>{m['outbound.failed']({}, { locale })}</Table.Th>
						<Table.Th>{m['outbound.denied']({}, { locale })}</Table.Th>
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
													? m['outbound.logs']({}, { locale })
													: m['outbound.summary']({}, { locale })}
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
