import { m, type Locale } from '#i18n'
import {
	ActionIcon,
	Badge,
	Button,
	Checkbox,
	Group,
	ScrollArea,
	SegmentedControl,
	Table,
	Text,
	TextInput,
	Title,
	Tooltip,
} from '@mantine/core'
import {
	IconPlayerPlay,
	IconPlayerStop,
	IconRotateClockwise,
	IconSearch,
	IconTerminal2,
	IconX,
} from '@tabler/icons-react'
import { pluginNodeIndexKey } from '@pluxel/core'
import { QueryClientContext } from '@tanstack/react-query'
import { createFileRoute } from '@tanstack/react-router'
import { useContext, useEffect, useMemo, useState } from 'react'
import { EmptyState } from '../../../components'
import { runtimeErrorMessage, useOptionalRuntimeManagementClient } from '../../../runtime'
import { buildPluginLogsHref } from '../../../workbench/paths'
import {
	dispatchPluginCatalogFilter,
	isPluginCatalogFilterPreset,
	type PluginCatalogFilterPreset,
} from '../../constants'
import { useOptionalAppLocale } from '../../frames/AppLocaleProvider'
import { notifyAndRecord } from '../../notifications/notifyBridge'
import { describePluginLifecycleOutcome } from '../../plugins/detail/controls/pluginControlModel'
import { describePluginControlBatchFailure } from '../../plugins/pluginControlBatchPresentation'
import {
	describePluginDefinition,
	describePluginExecution,
} from '../../plugins/pluginExecutionPresentation'
import { usePluginOverview, type PluginStatusEntry } from '../../plugins/pluginOverview'
import {
	describePluginStatus,
	readPluginPolicyTarget,
	type PluginStatusPresentation,
} from '../../plugins/pluginOverviewModel'
import {
	applyPluginLifecycleCommand,
	applyPluginLifecycleCommands,
	type PluginLifecycleCommand,
} from '../../plugins/pluginStatusActions'
import { useOptionalWorkspaceNavigation } from '../../workbench/context'
import { useDocumentWorkspace } from '../../workbench/document'
import { useOptionalWorkspaceSession } from '../../workbench/workspaceContext'
import { RouterLinkAdapter } from '../RouterLinkAdapter'
import classes from './_workbench.plugins.index.module.css'

type PluginsIndexSearch = {
	filter?: PluginCatalogFilterPreset
}

export type OpsStatusFilter = 'all' | 'running' | 'stopped' | 'attention'

function validatePluginsIndexSearch(search: Record<string, unknown>): PluginsIndexSearch {
	return isPluginCatalogFilterPreset(search.filter) ? { filter: search.filter } : {}
}

export function mapPresetToOpsFilter(filter?: PluginCatalogFilterPreset): OpsStatusFilter {
	switch (filter) {
		case 'running':
			return 'running'
		case 'stopped':
			return 'stopped'
		case 'attention':
		case 'unavailable':
			return 'attention'
		case 'all':
		default:
			return 'all'
	}
}

function statusBadgeColor(status: PluginStatusPresentation['status']): string {
	switch (status) {
		case 'running':
			return 'teal'
		case 'pending':
			return 'yellow'
		case 'error':
		case 'unavailable':
			return 'red'
		case 'stopped':
			return 'gray'
	}
}

function autoStartSourceLabel(
	source: 'declared' | 'saved' | 'default' | undefined,
	locale: Locale,
): string | null {
	const opts = { locale }
	switch (source) {
		case 'declared':
			return m['plugin.policy.sourceDeclared']({}, opts)
		case 'saved':
			return m['plugin.policy.sourceSaved']({}, opts)
		case 'default':
			return m['plugin.policy.sourceDefault']({}, opts)
		default:
			return null
	}
}

function batchActionLabel(command: PluginLifecycleCommand, locale: Locale): string {
	const opts = { locale }
	switch (command) {
		case 'start':
			return m['plugin.startAction']({}, opts)
		case 'restart':
			return m['plugin.restartAction']({}, opts)
		case 'stop':
			return m['plugin.stopAction']({}, opts)
	}
}

function PluginsIndexRoute() {
	const locale = useOptionalAppLocale()
	const { filter } = Route.useSearch()
	const session = useOptionalWorkspaceSession()
	const management = useOptionalRuntimeManagementClient()
	const queryClient = useContext(QueryClientContext)
	useDocumentWorkspace('plugins')

	useEffect(() => {
		if (!filter) return
		dispatchPluginCatalogFilter(filter)
		if (session) {
			void session.showTool().catch(() => {})
		}
	}, [filter, session])

	if (!management || !queryClient) {
		return (
			<EmptyState
				title={m['plugin.selectAPlugin']({}, { locale })}
				description={m['plugin.openAPluginFromThe']({}, { locale })}
				minHeight="100%"
			/>
		)
	}

	return <PluginsOperationsView initialFilter={filter} />
}

export function PluginsOperationsView({
	initialFilter,
}: {
	initialFilter?: PluginCatalogFilterPreset
}) {
	const locale = useOptionalAppLocale()
	const opts = { locale }
	const navigation = useOptionalWorkspaceNavigation()
	const management = useOptionalRuntimeManagementClient()
	const queryClient = useContext(QueryClientContext)
	const overview = usePluginOverview()

	const [search, setSearch] = useState('')
	const [statusFilter, setStatusFilter] = useState<OpsStatusFilter>(() =>
		mapPresetToOpsFilter(initialFilter),
	)
	const [selectedRoutes, setSelectedRoutes] = useState<ReadonlySet<string>>(() => new Set())
	const [busyRoute, setBusyRoute] = useState<string | null>(null)
	const [batchBusy, setBatchBusy] = useState(false)

	useEffect(() => {
		if (!initialFilter) return
		setStatusFilter(mapPresetToOpsFilter(initialFilter))
	}, [initialFilter])

	const statuses = useMemo(
		() => overview.overview?.status.statuses ?? [],
		[overview.overview?.status.statuses],
	)
	const statePolicy = overview.overview?.statePolicy

	const rows = useMemo(
		() =>
			statuses.map((plugin) => {
				const presentation = describePluginStatus(plugin, locale)
				const definition = describePluginDefinition(plugin.address.definition, locale)
				const execution = describePluginExecution(plugin.execution, locale)
				const autoStartPolicy = readPluginPolicyTarget(statePolicy, {
					field: 'autoStart',
					node: plugin.address,
				})
				const haystack = [
					plugin.label,
					plugin.route,
					plugin.reference,
					definition.compactLabel,
					definition.kindLabel,
					...definition.searchTerms,
					...execution.searchTerms,
				]
					.join(' ')
					.toLowerCase()
				return { plugin, presentation, definition, execution, autoStartPolicy, haystack }
			}),
		[locale, statePolicy, statuses],
	)

	const counts = useMemo(() => {
		let running = 0
		let stopped = 0
		let attention = 0
		for (const row of rows) {
			if (row.plugin.lifecycleState === 'running') running += 1
			if (row.plugin.lifecycleState === 'stopped') stopped += 1
			if (row.presentation.blocking) attention += 1
		}
		return { all: rows.length, running, stopped, attention }
	}, [rows])

	const normalizedSearch = search.trim().toLowerCase()
	const filteredRows = useMemo(
		() =>
			rows.filter((row) => {
				if (statusFilter === 'running' && row.plugin.lifecycleState !== 'running') return false
				if (statusFilter === 'stopped' && row.plugin.lifecycleState !== 'stopped') return false
				if (statusFilter === 'attention' && !row.presentation.blocking) return false
				if (normalizedSearch && !row.haystack.includes(normalizedSearch)) return false
				return true
			}),
		[normalizedSearch, rows, statusFilter],
	)

	const autoStartStopped = useMemo(
		() =>
			statuses.filter(
				(p) => p.autoStart && p.availability === 'available' && p.lifecycleState === 'stopped',
			),
		[statuses],
	)

	const selectedPlugins = useMemo(
		() => statuses.filter((plugin) => selectedRoutes.has(plugin.route)),
		[selectedRoutes, statuses],
	)

	const allVisibleSelected =
		filteredRows.length > 0 && filteredRows.every((row) => selectedRoutes.has(row.plugin.route))
	const someVisibleSelected =
		!allVisibleSelected && filteredRows.some((row) => selectedRoutes.has(row.plugin.route))

	const toggleRow = (route: string) => {
		setSelectedRoutes((prev) => {
			const next = new Set(prev)
			if (next.has(route)) next.delete(route)
			else next.add(route)
			return next
		})
	}

	const toggleAllVisible = () => {
		setSelectedRoutes((prev) => {
			const next = new Set(prev)
			if (allVisibleSelected) {
				for (const row of filteredRows) next.delete(row.plugin.route)
			} else {
				for (const row of filteredRows) next.add(row.plugin.route)
			}
			return next
		})
	}

	const startAllAutoStart = async () => {
		if (!management || !queryClient || autoStartStopped.length === 0) return
		setBatchBusy(true)
		try {
			const batch = await applyPluginLifecycleCommands(
				management,
				queryClient,
				autoStartStopped.map((p) => ({ address: p.address, command: 'start' as const })),
			)
			if (batch.ok) {
				notifyAndRecord({
					title: m['plugin.startTriggered']({}, opts),
					message: m['plugin.requestedStartForAutoStart']({ count: autoStartStopped.length }, opts),
					color: 'teal',
				})
			} else {
				const labelByKey = new Map(
					autoStartStopped.map((p) => [pluginNodeIndexKey(p.address), p.label]),
				)
				notifyAndRecord(
					describePluginControlBatchFailure(
						'lifecycle',
						batch,
						(address) =>
							labelByKey.get(pluginNodeIndexKey(address)) ?? address.definition.exportName,
						locale,
					),
				)
			}
		} catch (error: unknown) {
			notifyAndRecord({
				title: m['plugin.operationFailed']({}, opts),
				message: runtimeErrorMessage(error, m['common.operationFailed']({}, opts)),
				color: 'red',
			})
		} finally {
			setBatchBusy(false)
		}
	}

	const runBatchCommand = async (command: PluginLifecycleCommand) => {
		if (!management || !queryClient) return
		const targets =
			command === 'stop'
				? selectedPlugins
				: selectedPlugins.filter((plugin) => plugin.availability === 'available')
		if (targets.length === 0) return
		setBatchBusy(true)
		try {
			const batch = await applyPluginLifecycleCommands(
				management,
				queryClient,
				targets.map((plugin) => ({ address: plugin.address, command })),
			)
			if (batch.ok) {
				notifyAndRecord({
					title: m['plugin.opsViewTitle']({}, opts),
					message: m['plugin.opsBatchDone'](
						{ count: targets.length, action: batchActionLabel(command, locale) },
						opts,
					),
					color: 'teal',
				})
				setSelectedRoutes(new Set())
			} else {
				const labelByKey = new Map(
					targets.map((plugin) => [pluginNodeIndexKey(plugin.address), plugin.label]),
				)
				notifyAndRecord(
					describePluginControlBatchFailure(
						'lifecycle',
						batch,
						(address) =>
							labelByKey.get(pluginNodeIndexKey(address)) ?? address.definition.exportName,
						locale,
					),
				)
			}
		} catch (error: unknown) {
			notifyAndRecord({
				title: m['plugin.lifecycleFailedTitle']({}, opts),
				message: runtimeErrorMessage(error, m['common.operationFailed']({}, opts)),
				color: 'red',
			})
		} finally {
			setBatchBusy(false)
		}
	}

	const runOne = async (plugin: PluginStatusEntry) => {
		if (!management || !queryClient) return
		setBusyRoute(plugin.route)
		try {
			const command: PluginLifecycleCommand =
				plugin.lifecycleState === 'running' ? 'restart' : 'start'
			const batch = await applyPluginLifecycleCommand(
				management,
				queryClient,
				plugin.address,
				command,
			)
			if (batch.ok) {
				const result = batch.results[0]
				notifyAndRecord(
					result
						? {
								...describePluginLifecycleOutcome(plugin.label, command, result, locale),
								diagnosticText: JSON.stringify({ command, batch }, null, 2),
							}
						: {
								title: plugin.label,
								message:
									command === 'restart'
										? m['plugin.restartRequested']({}, opts)
										: m['plugin.startRequested']({}, opts),
								color: 'teal',
							},
				)
			} else {
				const result = batch.results[0]
				notifyAndRecord({
					...(batch.status === 'applied-with-issues' &&
					result?.ok === false &&
					result.code === 'lifecycle_failed'
						? describePluginLifecycleOutcome(plugin.label, command, result, locale)
						: describePluginControlBatchFailure('lifecycle', batch, () => plugin.label, locale)),
					diagnosticText: JSON.stringify({ command, batch }, null, 2),
				})
			}
		} catch (error: unknown) {
			notifyAndRecord({
				title: plugin.label,
				message: runtimeErrorMessage(error, m['common.operationFailed']({}, opts)),
				color: 'red',
			})
		} finally {
			setBusyRoute(null)
		}
	}

	if (!overview.hasSnapshot || statuses.length === 0) {
		return (
			<EmptyState
				title={m['plugin.selectAPlugin']({}, opts)}
				description={m['plugin.openAPluginFromThe']({}, opts)}
				minHeight="100%"
			/>
		)
	}

	const availableSelectedCount = selectedPlugins.filter(
		(plugin) => plugin.availability === 'available',
	).length

	return (
		<ScrollArea h="100%" type="auto">
			<div className={classes.page}>
				<div className={classes.header}>
					<div>
						<Title order={2} size="h3">
							{m['plugin.opsViewTitle']({}, opts)}
						</Title>
						<Text size="xs" c="dimmed" mt={2}>
							{m['plugin.opsViewSubtitle']({}, opts)}
						</Text>
					</div>
					{management && autoStartStopped.length > 0 && (
						<Button
							size="compact-xs"
							variant="light"
							color="teal"
							loading={batchBusy}
							leftSection={<IconPlayerPlay size={12} />}
							onClick={() => void startAllAutoStart()}
						>
							{m['plugin.startAutoStart']({ count: autoStartStopped.length }, opts)}
						</Button>
					)}
				</div>

				<div className={classes.toolbar}>
					<div className={classes.toolbarLeft}>
						<TextInput
							size="xs"
							className={classes.searchInput}
							value={search}
							onChange={(event) => setSearch(event.currentTarget.value)}
							placeholder={m['plugin.opsSearchPlaceholder']({}, opts)}
							aria-label={m['plugin.opsSearchPlaceholder']({}, opts)}
							leftSection={<IconSearch size={13} />}
							rightSection={
								search ? (
									<button
										type="button"
										className="plx-inputClear"
										aria-label={m['common.clear']({}, opts)}
										onClick={() => setSearch('')}
									>
										<IconX size={12} />
									</button>
								) : undefined
							}
						/>
						<SegmentedControl
							size="xs"
							value={statusFilter}
							onChange={(value) => setStatusFilter(value as OpsStatusFilter)}
							data={[
								{
									value: 'all',
									label: (
										<span className={classes.filterLabel}>
											<span>{m['plugin.opsStatusAll']({}, opts)}</span>
											<span className={classes.filterCount}>{counts.all}</span>
										</span>
									),
								},
								{
									value: 'running',
									label: (
										<span className={classes.filterLabel}>
											<span>{m['plugin.opsStatusRunning']({}, opts)}</span>
											<span className={classes.filterCount}>{counts.running}</span>
										</span>
									),
								},
								{
									value: 'stopped',
									label: (
										<span className={classes.filterLabel}>
											<span>{m['plugin.opsStatusStopped']({}, opts)}</span>
											<span className={classes.filterCount}>{counts.stopped}</span>
										</span>
									),
								},
								{
									value: 'attention',
									label: (
										<span className={classes.filterLabel}>
											<span>{m['plugin.opsStatusAttention']({}, opts)}</span>
											<span className={classes.filterCount}>{counts.attention}</span>
										</span>
									),
								},
							]}
						/>
					</div>
				</div>

				{selectedPlugins.length > 0 && (
					<div
						className={classes.batchBar}
						role="region"
						aria-label={m['plugin.opsViewTitle']({}, opts)}
					>
						<Text size="xs" fw={650}>
							{m['plugin.opsSelectedCount']({ count: selectedPlugins.length }, opts)}
						</Text>
						<Group gap="xs" wrap="wrap">
							<Button
								size="compact-xs"
								variant="light"
								color="teal"
								loading={batchBusy}
								disabled={!management || availableSelectedCount === 0}
								leftSection={<IconPlayerPlay size={12} />}
								onClick={() => void runBatchCommand('start')}
							>
								{m['plugin.opsBatchStart']({}, opts)}
							</Button>
							<Button
								size="compact-xs"
								variant="light"
								color="blue"
								loading={batchBusy}
								disabled={!management || availableSelectedCount === 0}
								leftSection={<IconRotateClockwise size={12} />}
								onClick={() => void runBatchCommand('restart')}
							>
								{m['plugin.opsBatchRestart']({}, opts)}
							</Button>
							<Button
								size="compact-xs"
								variant="light"
								color="red"
								loading={batchBusy}
								disabled={!management}
								leftSection={<IconPlayerStop size={12} />}
								onClick={() => void runBatchCommand('stop')}
							>
								{m['plugin.opsBatchStop']({}, opts)}
							</Button>
							<Button
								size="compact-xs"
								variant="subtle"
								color="gray"
								disabled={batchBusy}
								onClick={() => setSelectedRoutes(new Set())}
							>
								{m['plugin.opsClearSelection']({}, opts)}
							</Button>
						</Group>
					</div>
				)}

				<div className={classes.tableSurface}>
					<Table.ScrollContainer minWidth={840}>
						<Table
							className={classes.table}
							highlightOnHover
							verticalSpacing={7}
							horizontalSpacing="sm"
						>
							<Table.Thead>
								<Table.Tr>
									<Table.Th className={classes.checkboxCol}>
										<Checkbox
											size="xs"
											checked={allVisibleSelected}
											indeterminate={someVisibleSelected}
											disabled={filteredRows.length === 0}
											aria-label={m['plugin.opsStatusAll']({}, opts)}
											onChange={toggleAllVisible}
										/>
									</Table.Th>
									<Table.Th>{m['plugin.opsColPlugin']({}, opts)}</Table.Th>
									<Table.Th>{m['plugin.opsColStatus']({}, opts)}</Table.Th>
									<Table.Th>{m['plugin.opsColAutoStart']({}, opts)}</Table.Th>
									<Table.Th>{m['plugin.opsColSource']({}, opts)}</Table.Th>
									<Table.Th className={classes.actionsCol}>
										{m['plugin.opsColActions']({}, opts)}
									</Table.Th>
								</Table.Tr>
							</Table.Thead>
							<Table.Tbody>
								{filteredRows.length === 0 ? (
									<Table.Tr>
										<Table.Td colSpan={6} className={classes.emptyCell}>
											{m['plugin.opsNoMatches']({}, opts)}
										</Table.Td>
									</Table.Tr>
								) : (
									filteredRows.map(
										({ plugin, presentation, definition, execution, autoStartPolicy }) => {
											const isSelected = selectedRoutes.has(plugin.route)
											const isRunning = plugin.lifecycleState === 'running'
											const canControl = Boolean(management && plugin.availability === 'available')
											const sourceHint = autoStartSourceLabel(autoStartPolicy?.source, locale)
											const logsHref = buildPluginLogsHref(plugin.address)
											const subtext =
												definition.compactLabel && definition.compactLabel !== plugin.label
													? definition.compactLabel
													: plugin.route

											return (
												<Table.Tr
													key={plugin.route}
													className={classes.row}
													data-selected={isSelected ? 'true' : undefined}
												>
													<Table.Td className={classes.checkboxCol}>
														<Checkbox
															size="xs"
															checked={isSelected}
															aria-label={plugin.label}
															onChange={() => toggleRow(plugin.route)}
														/>
													</Table.Td>
													<Table.Td>
														<div className={classes.pluginCell}>
															<span
																className={classes.statusDot}
																data-status={presentation.status}
																aria-hidden
															/>
															<div className={classes.pluginMeta}>
																<RouterLinkAdapter
																	to={`/plugins/${plugin.route}`}
																	className={classes.pluginLink}
																>
																	{plugin.label}
																</RouterLinkAdapter>
																<span className={classes.pluginSubtext} title={plugin.route}>
																	{subtext}
																</span>
															</div>
														</div>
													</Table.Td>
													<Table.Td>
														<div className={classes.statusCell}>
															<div>
																<Badge
																	size="xs"
																	variant="light"
																	color={statusBadgeColor(presentation.status)}
																>
																	{presentation.label}
																</Badge>
															</div>
															{presentation.blocking && presentation.attention?.message && (
																<span
																	className={classes.attentionReason}
																	data-tone={presentation.attention.tone}
																	title={presentation.attention.message}
																>
																	{presentation.attention.message}
																</span>
															)}
														</div>
													</Table.Td>
													<Table.Td className={classes.metaCol}>
														<div className={classes.metaStack}>
															<Badge
																size="xs"
																variant={plugin.autoStart ? 'light' : 'outline'}
																color={plugin.autoStart ? 'blue' : 'gray'}
																className={classes.metaBadge}
															>
																{plugin.autoStart
																	? m['plugin.summaryAutoStartOn']({}, opts)
																	: m['plugin.summaryAutoStartOff']({}, opts)}
															</Badge>
															{sourceHint && (
																<span className={classes.metaSubtext}>{sourceHint}</span>
															)}
														</div>
													</Table.Td>
													<Table.Td className={classes.metaCol}>
														<div className={classes.metaStack}>
															{plugin.execution.kind !== 'unreported' ? (
																<Badge
																	size="xs"
																	variant="light"
																	color={execution.badgeTone}
																	className={classes.metaBadge}
																>
																	{execution.badgeLabel}
																</Badge>
															) : null}
															<span className={classes.metaSubtext}>{definition.kindLabel}</span>
														</div>
													</Table.Td>
													<Table.Td className={classes.actionsCol}>
														<div className={classes.actionsGroup}>
															<Tooltip
																label={
																	isRunning
																		? m['plugin.restartAction']({}, opts)
																		: m['plugin.startAction']({}, opts)
																}
															>
																<ActionIcon
																	size="sm"
																	variant="subtle"
																	color={isRunning ? 'blue' : 'teal'}
																	disabled={!canControl || batchBusy}
																	loading={busyRoute === plugin.route}
																	aria-label={`${plugin.label}: ${isRunning ? m['plugin.restartAction']({}, opts) : m['plugin.startAction']({}, opts)}`}
																	onClick={() => void runOne(plugin)}
																>
																	{isRunning ? (
																		<IconRotateClockwise size={14} />
																	) : (
																		<IconPlayerPlay size={14} />
																	)}
																</ActionIcon>
															</Tooltip>
															<Tooltip label={m['plugin.openLogs']({}, opts)}>
																{navigation ? (
																	<ActionIcon
																		size="sm"
																		variant="subtle"
																		color="gray"
																		aria-label={`${plugin.label}: ${m['plugin.openLogs']({}, opts)}`}
																		onClick={() =>
																			navigation.openTab({
																				path: logsHref,
																				title: m['plugin.logsTabTitle'](
																					{ label: plugin.label },
																					opts,
																				),
																			})
																		}
																	>
																		<IconTerminal2 size={14} />
																	</ActionIcon>
																) : (
																	<ActionIcon
																		component={RouterLinkAdapter}
																		to={logsHref}
																		size="sm"
																		variant="subtle"
																		color="gray"
																		aria-label={`${plugin.label}: ${m['plugin.openLogs']({}, opts)}`}
																	>
																		<IconTerminal2 size={14} />
																	</ActionIcon>
																)}
															</Tooltip>
														</div>
													</Table.Td>
												</Table.Tr>
											)
										},
									)
								)}
							</Table.Tbody>
						</Table>
					</Table.ScrollContainer>
				</div>
			</div>
		</ScrollArea>
	)
}

export const Route = createFileRoute('/_workbench/plugins/')({
	validateSearch: validatePluginsIndexSearch,
	staticData: { worksplit: { title: '插件' } },
	component: PluginsIndexRoute,
})
