import { m } from '#i18n/messages'
import { Alert, Badge, Group, Loader, Paper, Stack, Table, Text, Title } from '@mantine/core'
import { useQuery } from '@tanstack/react-query'
import { useMemo, useState } from 'react'
import {
	type SecurityAuditEvent,
	runtimeErrorMessage,
	useRuntimeManagementClient,
} from '../../runtime'
import { EmptyState, ErrorState, TableFilterBar } from '../../components'
import { useOptionalAppLocale } from '../frames/AppLocaleProvider'
import { managementQueryKeys } from '../managementQuery'
import { RefreshAction } from '../workbench/RefreshAction'

function toneForEventStatus(status: SecurityAuditEvent['status']): string {
	switch (status) {
		case 'success':
			return 'green'
		case 'failure':
			return 'red'
		default:
			return 'blue'
	}
}

export function SecurityAuditScreen() {
	const locale = useOptionalAppLocale()
	const opts = { locale }
	const security = useRuntimeManagementClient().security
	const [search, setSearch] = useState('')
	const [statusFilter, setStatusFilter] = useState<'all' | 'failure' | 'success'>('all')
	const [expandedId, setExpandedId] = useState<string | null>(null)
	const eventTimeFormatter = useMemo(
		() => new Intl.DateTimeFormat(locale, { dateStyle: 'short', timeStyle: 'short' }),
		[locale],
	)
	const query = useQuery<readonly SecurityAuditEvent[]>({
		queryKey: managementQueryKeys.securityEvents(),
		queryFn: () => security.listEvents(),
	})
	const events = useMemo(() => query.data ?? [], [query.data])
	const loading = query.isPending
	const refreshing = query.isFetching
	const error = query.error
		? runtimeErrorMessage(query.error, m['security.auditLoadFallback']({}, opts))
		: null

	const normalizedSearch = search.trim().toLowerCase()
	const visibleEvents = useMemo(() => {
		return events.filter((event) => {
			if (statusFilter !== 'all' && event.status !== statusFilter) return false
			if (!normalizedSearch) return true
			const haystack = [event.area, event.action, event.message, event.reason, event.status]
				.filter(Boolean)
				.join(' ')
				.toLowerCase()
			return haystack.includes(normalizedSearch)
		})
	}, [events, normalizedSearch, statusFilter])

	if (loading) {
		return (
			<Group role="status" justify="center" p="xl">
				<Loader size="sm" />
				<Text c="dimmed">{m['security.auditLoading']({}, opts)}</Text>
			</Group>
		)
	}

	if (error && !query.data) {
		return (
			<ErrorState
				title={m['security.auditLoadFailed']({}, opts)}
				message={error}
				onRetry={() => void query.refetch()}
			/>
		)
	}

	const failures = events.filter((event) => event.status === 'failure').length
	const statusLabel = (status: SecurityAuditEvent['status']) => {
		if (status === 'success') return m['security.auditFilterSuccess']({}, opts)
		if (status === 'failure') return m['security.auditFilterFailure']({}, opts)
		return status
	}

	return (
		<Stack gap="md" miw={0}>
			<Group gap="sm" justify="space-between" wrap="wrap">
				<Group gap="sm">
					<Title order={2} size="h4">
						{m['security.auditTitle']({}, opts)}
					</Title>
					<RefreshAction
						label={m['security.auditRefresh']({}, opts)}
						loading={refreshing}
						onClick={() => void query.refetch()}
					/>
					<Group gap="xs">
						<Badge variant="light" color="gray">
							{m['security.auditTotalBadge']({ count: events.length }, opts)}
						</Badge>
						<Badge variant="light" color={failures > 0 ? 'red' : 'gray'}>
							{m['security.auditFailureBadge']({ count: failures }, opts)}
						</Badge>
					</Group>
				</Group>
				{events.length > 0 && (
					<TableFilterBar
						filterValue={statusFilter}
						onFilterChange={setStatusFilter}
						filterOptions={[
							{ value: 'all', label: m['security.auditFilterAll']({}, opts) },
							{ value: 'failure', label: m['security.auditFilterFailure']({}, opts) },
							{ value: 'success', label: m['security.auditFilterSuccess']({}, opts) },
						]}
						searchValue={search}
						onSearchChange={setSearch}
						searchPlaceholder={m['security.auditSearchPlaceholder']({}, opts)}
						searchWidth={220}
					/>
				)}
			</Group>

			{error ? (
				<Alert color="red" title={m['security.auditLoadFailed']({}, opts)}>
					{error}
				</Alert>
			) : null}

			<Paper withBorder p="sm">
				{visibleEvents.length === 0 ? (
					<EmptyState
						title={m['security.auditEmptyTitle']({}, opts)}
						description={
							events.length > 0
								? m['security.auditEmptyFiltered']({}, opts)
								: m['security.auditEmptyDesc']({}, opts)
						}
						minHeight="100%"
					/>
				) : (
					<Table.ScrollContainer minWidth={720}>
						<Table striped highlightOnHover verticalSpacing={6}>
							<Table.Thead>
								<Table.Tr>
									<Table.Th>{m['security.colTime']({}, opts)}</Table.Th>
									<Table.Th>{m['security.colArea']({}, opts)}</Table.Th>
									<Table.Th>{m['security.colAction']({}, opts)}</Table.Th>
									<Table.Th>{m['security.colStatus']({}, opts)}</Table.Th>
									<Table.Th>{m['security.colMessage']({}, opts)}</Table.Th>
								</Table.Tr>
							</Table.Thead>
							<Table.Tbody>
								{visibleEvents.map((event) => {
									const expanded = expandedId === event.id
									const detailText = event.message ?? event.reason ?? '-'
									return (
										<Table.Tr
											key={event.id}
											onClick={() => setExpandedId(expanded ? null : event.id)}
											style={{ cursor: 'pointer' }}
										>
											<Table.Td>{eventTimeFormatter.format(new Date(event.at))}</Table.Td>
											<Table.Td>{event.area}</Table.Td>
											<Table.Td>{event.action}</Table.Td>
											<Table.Td>
												<Badge size="sm" color={toneForEventStatus(event.status)}>
													{statusLabel(event.status)}
												</Badge>
											</Table.Td>
											<Table.Td>
												<Text
													size="sm"
													lineClamp={expanded ? undefined : 2}
													style={
														expanded
															? { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }
															: undefined
													}
												>
													{detailText}
												</Text>
											</Table.Td>
										</Table.Tr>
									)
								})}
							</Table.Tbody>
						</Table>
					</Table.ScrollContainer>
				)}
			</Paper>
		</Stack>
	)
}
