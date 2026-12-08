import { m, type Locale } from '#i18n'
import {
	ActionIcon,
	Badge,
	Button,
	Checkbox,
	Group,
	Popover,
	Switch,
	Table,
	Text,
	TextInput,
	Title,
	Tooltip,
} from '@mantine/core'
import {
	IconArrowDown,
	IconArrowsSort,
	IconArrowUp,
	IconCheck,
	IconFilter,
	IconFilterFilled,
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
import {
	type ReactNode,
	useCallback,
	useContext,
	useEffect,
	useMemo,
	useRef,
	useState,
} from 'react'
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
	setPluginAutoStarts,
	type PluginLifecycleCommand,
} from '../../plugins/pluginStatusActions'
import { useOptionalWorkspaceNavigation } from '../../workbench/context'
import { useDocumentWorkspace } from '../../workbench/document'
import { isActiveHotkeyScope } from '../../workbench/hotkeyScope'
import { useOptionalWorkspaceSession } from '../../workbench/workspaceContext'
import { RouterLinkAdapter } from '../RouterLinkAdapter'
import classes from './_workbench.plugins.index.module.css'

type PluginsIndexSearch = {
	filter?: PluginCatalogFilterPreset
}

export type OpsStatusFilter = 'all' | 'running' | 'stopped' | 'attention'
export type OpsAutoStartFilter = 'all' | 'on' | 'off'
export type OpsPolicyFilter = 'all' | 'saved' | 'declared' | 'default'
export type OpsSortKey = 'default' | 'plugin' | 'status' | 'autoStart' | 'source'
export type OpsSortDir = 'asc' | 'desc'

type SortableColumnKey = Exclude<OpsSortKey, 'default'>
type FilterPopoverKey = 'status' | 'autoStart' | 'source'
type PolicySourceValue = 'declared' | 'saved' | 'default'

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

function isEditableTarget(target: EventTarget | null): boolean {
	if (!(target instanceof HTMLElement)) return false
	if (target.isContentEditable) return true
	if (target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement) return true
	if (target instanceof HTMLInputElement) {
		return !['checkbox', 'radio', 'button', 'submit', 'reset'].includes(target.type)
	}
	return Boolean(target.closest('[contenteditable="true"], [role="textbox"]'))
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

function statusSortRank(status: PluginStatusPresentation['status']): number {
	switch (status) {
		case 'error':
			return 0
		case 'unavailable':
			return 1
		case 'pending':
			return 2
		case 'running':
			return 3
		case 'stopped':
			return 4
	}
}

function policySortRank(source: PolicySourceValue): number {
	switch (source) {
		case 'saved':
			return 0
		case 'declared':
			return 1
		case 'default':
			return 2
	}
}

function autoStartSourceLabel(
	source: PolicySourceValue | undefined,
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

function policyFilterLabel(filter: Exclude<OpsPolicyFilter, 'all'>, locale: Locale): string {
	const opts = { locale }
	switch (filter) {
		case 'saved':
			return m['plugin.opsPolicySaved']({}, opts)
		case 'declared':
			return m['plugin.opsPolicyHost']({}, opts)
		case 'default':
			return m['plugin.opsPolicyDefault']({}, opts)
	}
}

function statusFilterLabel(filter: Exclude<OpsStatusFilter, 'all'>, locale: Locale): string {
	const opts = { locale }
	switch (filter) {
		case 'running':
			return m['plugin.opsStatusRunning']({}, opts)
		case 'stopped':
			return m['plugin.opsStatusStopped']({}, opts)
		case 'attention':
			return m['plugin.opsStatusAttention']({}, opts)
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

function FilterOptionButton({
	label,
	count,
	active,
	onClick,
}: {
	label: string
	count?: number
	active: boolean
	onClick: () => void
}) {
	return (
		<button
			type="button"
			className={classes.filterOption}
			data-active={active ? 'true' : undefined}
			aria-pressed={active}
			onClick={onClick}
		>
			<span className={classes.filterOptionLeft}>
				<span className={classes.filterCheck} aria-hidden>
					{active ? <IconCheck size={12} /> : null}
				</span>
				<span>{label}</span>
			</span>
			{count !== undefined ? <span className={classes.filterOptionCount}>{count}</span> : null}
		</button>
	)
}

function ColumnHeaderCell({
	columnKey,
	label,
	sortKey,
	sortDir,
	onToggleSort,
	locale,
	filter,
}: {
	columnKey: SortableColumnKey
	label: string
	sortKey: OpsSortKey
	sortDir: OpsSortDir
	onToggleSort: (column: SortableColumnKey) => void
	locale: Locale
	filter?: ReactNode
}) {
	const opts = { locale }
	const isSorted = sortKey === columnKey
	const ariaSort = isSorted ? (sortDir === 'asc' ? 'ascending' : 'descending') : 'none'
	const nextSortLabel = !isSorted
		? m['plugin.opsSortAsc']({}, opts)
		: sortDir === 'asc'
			? m['plugin.opsSortDesc']({}, opts)
			: m['plugin.opsSortDefault']({}, opts)
	const SortIcon = !isSorted ? IconArrowsSort : sortDir === 'asc' ? IconArrowUp : IconArrowDown

	return (
		<Table.Th aria-sort={ariaSort}>
			<div className={classes.thInner}>
				<Tooltip label={`${label} · ${nextSortLabel}`} openDelay={350}>
					<button
						type="button"
						className={classes.thSortBtn}
						data-active={isSorted ? 'true' : undefined}
						aria-label={`${label}: ${nextSortLabel}`}
						onClick={() => onToggleSort(columnKey)}
					>
						<span>{label}</span>
						<SortIcon size={12} className={classes.sortIcon} aria-hidden />
					</button>
				</Tooltip>
				{filter}
			</div>
		</Table.Th>
	)
}

function ColumnFilterPopover({
	columnLabel,
	active,
	opened,
	onChange,
	locale,
	children,
}: {
	columnLabel: string
	active: boolean
	opened: boolean
	onChange: (next: boolean) => void
	locale: Locale
	children: ReactNode
}) {
	const filterAriaLabel = m['plugin.opsFilterColumn']({ column: columnLabel }, { locale })
	return (
		<Popover
			opened={opened}
			onChange={onChange}
			position="bottom-start"
			offset={6}
			shadow="md"
			withinPortal
		>
			<Popover.Target>
				<ActionIcon
					size="xs"
					variant={active ? 'light' : 'subtle'}
					color={active ? 'brand' : 'gray'}
					className={classes.thFilterBtn}
					data-active={active ? 'true' : undefined}
					aria-label={filterAriaLabel}
					aria-expanded={opened}
					onClick={() => onChange(!opened)}
				>
					{active ? <IconFilterFilled size={12} /> : <IconFilter size={12} />}
				</ActionIcon>
			</Popover.Target>
			<Popover.Dropdown p={6}>
				<div className={classes.filterPopover}>{children}</div>
			</Popover.Dropdown>
		</Popover>
	)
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

	const rootRef = useRef<HTMLDivElement>(null)
	const searchInputRef = useRef<HTMLInputElement>(null)

	const [search, setSearch] = useState('')
	const [statusFilter, setStatusFilter] = useState<OpsStatusFilter>(() =>
		mapPresetToOpsFilter(initialFilter),
	)
	const [autoStartFilter, setAutoStartFilter] = useState<OpsAutoStartFilter>('all')
	const [policyFilter, setPolicyFilter] = useState<OpsPolicyFilter>('all')
	const [sourceKindFilter, setSourceKindFilter] = useState<string>('all')
	const [execModeFilter, setExecModeFilter] = useState<string>('all')
	const [sort, setSort] = useState<{ key: OpsSortKey; dir: OpsSortDir }>({
		key: 'default',
		dir: 'asc',
	})
	const sortKey = sort.key
	const sortDir = sort.dir
	const [openFilterPopover, setOpenFilterPopover] = useState<FilterPopoverKey | null>(null)
	const [selectedRoutes, setSelectedRoutes] = useState<ReadonlySet<string>>(() => new Set())
	const [busyRoute, setBusyRoute] = useState<string | null>(null)
	const [autoStartBusyRoute, setAutoStartBusyRoute] = useState<string | null>(null)
	const [batchBusy, setBatchBusy] = useState(false)

	useEffect(() => {
		if (!initialFilter) return
		setStatusFilter(mapPresetToOpsFilter(initialFilter))
	}, [initialFilter])

	const clearColumnFilters = useCallback(() => {
		setStatusFilter('all')
		setAutoStartFilter('all')
		setPolicyFilter('all')
		setSourceKindFilter('all')
		setExecModeFilter('all')
	}, [])

	const hasActiveColumnFilters =
		statusFilter !== 'all' ||
		autoStartFilter !== 'all' ||
		policyFilter !== 'all' ||
		sourceKindFilter !== 'all' ||
		execModeFilter !== 'all'

	useEffect(() => {
		const onKeyDown = (event: KeyboardEvent) => {
			const root = rootRef.current
			if (!root || !isActiveHotkeyScope(root, event.target)) return
			if (
				event.key === '/' &&
				!event.ctrlKey &&
				!event.metaKey &&
				!event.altKey &&
				!isEditableTarget(event.target)
			) {
				event.preventDefault()
				searchInputRef.current?.focus()
				searchInputRef.current?.select()
				return
			}
			if (event.key === 'Escape') {
				if (openFilterPopover !== null) {
					event.preventDefault()
					setOpenFilterPopover(null)
					return
				}
				if (selectedRoutes.size > 0) {
					event.preventDefault()
					setSelectedRoutes(new Set())
					return
				}
				if (search || hasActiveColumnFilters) {
					event.preventDefault()
					setSearch('')
					clearColumnFilters()
					if (document.activeElement === searchInputRef.current) {
						searchInputRef.current?.blur()
					}
				}
			}
		}
		window.addEventListener('keydown', onKeyDown)
		return () => window.removeEventListener('keydown', onKeyDown)
	}, [clearColumnFilters, hasActiveColumnFilters, openFilterPopover, search, selectedRoutes.size])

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
				const autoStartPolicySource: PolicySourceValue = autoStartPolicy?.source ?? 'default'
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
				return {
					plugin,
					presentation,
					definition,
					execution,
					autoStartPolicy,
					autoStartPolicySource,
					haystack,
				}
			}),
		[locale, statePolicy, statuses],
	)

	const counts = useMemo(() => {
		let running = 0
		let stopped = 0
		let attention = 0
		let autoStartOn = 0
		let autoStartOff = 0
		let policySaved = 0
		let policyDeclared = 0
		let policyDefault = 0
		const sourceKinds = new Map<string, number>()
		const execModes = new Map<string, number>()

		for (const row of rows) {
			if (row.plugin.lifecycleState === 'running') running += 1
			if (row.plugin.lifecycleState === 'stopped') stopped += 1
			if (row.presentation.blocking) attention += 1
			if (row.plugin.autoStart) autoStartOn += 1
			else autoStartOff += 1
			if (row.autoStartPolicySource === 'saved') policySaved += 1
			else if (row.autoStartPolicySource === 'declared') policyDeclared += 1
			else policyDefault += 1
			sourceKinds.set(
				row.definition.kindLabel,
				(sourceKinds.get(row.definition.kindLabel) ?? 0) + 1,
			)
			execModes.set(row.execution.badgeLabel, (execModes.get(row.execution.badgeLabel) ?? 0) + 1)
		}
		return {
			all: rows.length,
			running,
			stopped,
			attention,
			autoStartOn,
			autoStartOff,
			policySaved,
			policyDeclared,
			policyDefault,
			sourceKinds: [...sourceKinds.entries()],
			execModes: [...execModes.entries()],
		}
	}, [rows])

	const normalizedSearch = search.trim().toLowerCase()
	const filteredRows = useMemo(() => {
		const matched = rows.filter((row) => {
			if (statusFilter === 'running' && row.plugin.lifecycleState !== 'running') return false
			if (statusFilter === 'stopped' && row.plugin.lifecycleState !== 'stopped') return false
			if (statusFilter === 'attention' && !row.presentation.blocking) return false
			if (autoStartFilter === 'on' && !row.plugin.autoStart) return false
			if (autoStartFilter === 'off' && row.plugin.autoStart) return false
			if (policyFilter !== 'all' && row.autoStartPolicySource !== policyFilter) return false
			if (sourceKindFilter !== 'all' && row.definition.kindLabel !== sourceKindFilter) return false
			if (execModeFilter !== 'all' && row.execution.badgeLabel !== execModeFilter) return false
			if (normalizedSearch && !row.haystack.includes(normalizedSearch)) return false
			return true
		})

		const direction = sortDir === 'asc' ? 1 : -1
		return [...matched].sort((a, b) => {
			const compareName = () =>
				a.plugin.label.localeCompare(b.plugin.label, locale, { sensitivity: 'base' }) ||
				a.plugin.route.localeCompare(b.plugin.route)
			switch (sortKey) {
				case 'default': {
					const blockingDiff = (a.presentation.blocking ? 0 : 1) - (b.presentation.blocking ? 0 : 1)
					if (blockingDiff !== 0) return blockingDiff
					const statusDiff =
						statusSortRank(a.presentation.status) - statusSortRank(b.presentation.status)
					if (statusDiff !== 0) return statusDiff
					return compareName()
				}
				case 'plugin':
					return compareName() * direction
				case 'status': {
					const statusDiff =
						statusSortRank(a.presentation.status) - statusSortRank(b.presentation.status)
					return (statusDiff !== 0 ? statusDiff : compareName()) * direction
				}
				case 'autoStart': {
					const enabledDiff = (a.plugin.autoStart ? 0 : 1) - (b.plugin.autoStart ? 0 : 1)
					if (enabledDiff !== 0) return enabledDiff * direction
					const policyDiff =
						policySortRank(a.autoStartPolicySource) - policySortRank(b.autoStartPolicySource)
					return (policyDiff !== 0 ? policyDiff : compareName()) * direction
				}
				case 'source': {
					const kindDiff = a.definition.kindLabel.localeCompare(b.definition.kindLabel, locale, {
						sensitivity: 'base',
					})
					if (kindDiff !== 0) return kindDiff * direction
					const execDiff = a.execution.badgeLabel.localeCompare(b.execution.badgeLabel, locale, {
						sensitivity: 'base',
					})
					return (execDiff !== 0 ? execDiff : compareName()) * direction
				}
			}
		})
	}, [
		autoStartFilter,
		execModeFilter,
		locale,
		normalizedSearch,
		policyFilter,
		rows,
		sortDir,
		sortKey,
		sourceKindFilter,
		statusFilter,
	])

	const toggleSort = useCallback((column: SortableColumnKey) => {
		setSort((current) => {
			if (current.key !== column) return { key: column, dir: 'asc' }
			if (current.dir === 'asc') return { key: column, dir: 'desc' }
			return { key: 'default', dir: 'asc' }
		})
	}, [])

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

	const writableAutoStartSelected = useMemo(
		() =>
			selectedPlugins.filter((plugin) =>
				Boolean(
					readPluginPolicyTarget(statePolicy, {
						field: 'autoStart',
						node: plugin.address,
					})?.canWrite,
				),
			),
		[selectedPlugins, statePolicy],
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

	const runBatchAutoStart = async (autoStart: boolean) => {
		if (!management || !queryClient || !statePolicy || writableAutoStartSelected.length === 0)
			return
		const targets = writableAutoStartSelected
		setBatchBusy(true)
		try {
			const batch = await setPluginAutoStarts(
				management,
				queryClient,
				targets.map(({ address }) => ({ address, autoStart })),
				statePolicy.managedRevision,
			)
			if (batch.ok) {
				notifyAndRecord({
					title: autoStart
						? m['plugin.autoStartEnabled']({}, opts)
						: m['plugin.autoStartDisabled']({}, opts),
					message: m['plugin.opsBatchDone'](
						{
							count: targets.length,
							action: autoStart
								? m['plugin.opsBatchAutoStartOn']({}, opts)
								: m['plugin.opsBatchAutoStartOff']({}, opts),
						},
						opts,
					),
					color: 'teal',
					diagnosticText: JSON.stringify(batch, null, 2),
				})
				setSelectedRoutes(new Set())
			} else {
				const labelByKey = new Map(
					targets.map((plugin) => [pluginNodeIndexKey(plugin.address), plugin.label]),
				)
				notifyAndRecord(
					describePluginControlBatchFailure(
						'auto-start',
						batch,
						(address) =>
							labelByKey.get(pluginNodeIndexKey(address)) ?? address.definition.exportName,
						locale,
					),
				)
			}
		} catch (error: unknown) {
			notifyAndRecord({
				title: m['plugin.autoStartUpdateFailed']({}, opts),
				message: runtimeErrorMessage(error, m['common.operationFailed']({}, opts)),
				color: 'red',
			})
		} finally {
			setBatchBusy(false)
		}
	}

	const toggleAutoStart = async (plugin: PluginStatusEntry, nextChecked: boolean) => {
		if (!management || !queryClient || !statePolicy) return
		const policy = readPluginPolicyTarget(statePolicy, {
			field: 'autoStart',
			node: plugin.address,
		})
		if (!policy?.canWrite || autoStartBusyRoute === plugin.route || batchBusy) return
		setAutoStartBusyRoute(plugin.route)
		try {
			const result = await setPluginAutoStarts(
				management,
				queryClient,
				[{ address: plugin.address, autoStart: nextChecked }],
				statePolicy.managedRevision,
			)
			if (result.ok === false) {
				notifyAndRecord(
					describePluginControlBatchFailure('auto-start', result, () => plugin.label, locale),
				)
				return
			}
			notifyAndRecord({
				title: nextChecked
					? m['plugin.autoStartEnabled']({}, opts)
					: m['plugin.autoStartDisabled']({}, opts),
				message: nextChecked
					? m['plugin.autoStartEnabledMsg']({ label: plugin.label }, opts)
					: m['plugin.autoStartDisabledMsg']({ label: plugin.label }, opts),
				color: 'teal',
				diagnosticText: JSON.stringify(result, null, 2),
			})
		} catch (error: unknown) {
			notifyAndRecord({
				title: m['plugin.autoStartUpdateFailed']({}, opts),
				message: runtimeErrorMessage(error, m['common.operationFailed']({}, opts)),
				color: 'red',
			})
		} finally {
			setAutoStartBusyRoute(null)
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

	const activeFilterChips: { key: string; label: string; onRemove: () => void }[] = []
	if (statusFilter !== 'all') {
		activeFilterChips.push({
			key: 'status',
			label: `${m['plugin.opsColStatus']({}, opts)}: ${statusFilterLabel(statusFilter, locale)}`,
			onRemove: () => setStatusFilter('all'),
		})
	}
	if (autoStartFilter !== 'all') {
		activeFilterChips.push({
			key: 'autoStart',
			label: `${m['plugin.opsColAutoStart']({}, opts)}: ${
				autoStartFilter === 'on'
					? m['plugin.opsAutoStartOn']({}, opts)
					: m['plugin.opsAutoStartOff']({}, opts)
			}`,
			onRemove: () => setAutoStartFilter('all'),
		})
	}
	if (policyFilter !== 'all') {
		activeFilterChips.push({
			key: 'policy',
			label: policyFilterLabel(policyFilter, locale),
			onRemove: () => setPolicyFilter('all'),
		})
	}
	if (sourceKindFilter !== 'all') {
		activeFilterChips.push({
			key: 'sourceKind',
			label: `${m['plugin.opsColSource']({}, opts)}: ${sourceKindFilter}`,
			onRemove: () => setSourceKindFilter('all'),
		})
	}
	if (execModeFilter !== 'all') {
		activeFilterChips.push({
			key: 'execMode',
			label: execModeFilter,
			onRemove: () => setExecModeFilter('all'),
		})
	}

	const statusColumnLabel = m['plugin.opsColStatus']({}, opts)
	const autoStartColumnLabel = m['plugin.opsColAutoStart']({}, opts)
	const sourceColumnLabel = m['plugin.opsColSource']({}, opts)

	return (
		<div ref={rootRef} className={classes.page} data-plx-hotkey-scope="plugins-ops">
			<div className={classes.header}>
				<div>
					<Title order={2} size="h3">
						{m['plugin.opsViewTitle']({}, opts)}
					</Title>
					<Text size="xs" c="dimmed" mt={2}>
						{m['plugin.opsViewSubtitle']({}, opts)}
					</Text>
				</div>
			</div>

			<div className={classes.toolbar}>
				<div className={classes.toolbarLeft}>
					<TextInput
						ref={searchInputRef}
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
					{counts.attention > 0 && (
						<Button
							size="compact-xs"
							variant={statusFilter === 'attention' ? 'filled' : 'light'}
							color="red"
							aria-pressed={statusFilter === 'attention'}
							onClick={() =>
								setStatusFilter((current) => (current === 'attention' ? 'all' : 'attention'))
							}
						>
							<span className={classes.filterLabel}>
								<span>{m['plugin.opsStatusAttention']({}, opts)}</span>
								<span className={classes.filterCount}>{counts.attention}</span>
							</span>
						</Button>
					)}
				</div>

				<div className={classes.toolbarRight}>
					<span className={classes.showingCount}>
						{m['plugin.opsShowingCount'](
							{ visible: filteredRows.length, total: statuses.length },
							opts,
						)}
					</span>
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
			</div>

			{activeFilterChips.length > 0 && (
				<div className={classes.activeFiltersBar}>
					{activeFilterChips.map((chip) => (
						<span key={chip.key} className={classes.filterChip}>
							<span>{chip.label}</span>
							<button
								type="button"
								className={classes.chipRemove}
								aria-label={`${m['common.clear']({}, opts)}: ${chip.label}`}
								onClick={chip.onRemove}
							>
								<IconX size={11} />
							</button>
						</span>
					))}
					<Button size="compact-xs" variant="subtle" color="gray" onClick={clearColumnFilters}>
						{m['plugin.opsClearFilters']({}, opts)}
					</Button>
				</div>
			)}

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
							variant="default"
							loading={batchBusy}
							disabled={
								!management || !statePolicy || writableAutoStartSelected.length === 0 || batchBusy
							}
							onClick={() => void runBatchAutoStart(true)}
						>
							{m['plugin.opsBatchAutoStartOn']({}, opts)}
						</Button>
						<Button
							size="compact-xs"
							variant="default"
							loading={batchBusy}
							disabled={
								!management || !statePolicy || writableAutoStartSelected.length === 0 || batchBusy
							}
							onClick={() => void runBatchAutoStart(false)}
						>
							{m['plugin.opsBatchAutoStartOff']({}, opts)}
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
				<div className={classes.tableScroll}>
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
								<ColumnHeaderCell
									columnKey="plugin"
									label={m['plugin.opsColPlugin']({}, opts)}
									sortKey={sortKey}
									sortDir={sortDir}
									onToggleSort={toggleSort}
									locale={locale}
								/>
								<ColumnHeaderCell
									columnKey="status"
									label={statusColumnLabel}
									sortKey={sortKey}
									sortDir={sortDir}
									onToggleSort={toggleSort}
									locale={locale}
									filter={
										<ColumnFilterPopover
											columnLabel={statusColumnLabel}
											active={statusFilter !== 'all'}
											opened={openFilterPopover === 'status'}
											onChange={(next) => setOpenFilterPopover(next ? 'status' : null)}
											locale={locale}
										>
											<div className={classes.filterSection}>
												<FilterOptionButton
													label={m['plugin.opsStatusAll']({}, opts)}
													count={counts.all}
													active={statusFilter === 'all'}
													onClick={() => {
														setStatusFilter('all')
														setOpenFilterPopover(null)
													}}
												/>
												<FilterOptionButton
													label={m['plugin.opsStatusRunning']({}, opts)}
													count={counts.running}
													active={statusFilter === 'running'}
													onClick={() => {
														setStatusFilter('running')
														setOpenFilterPopover(null)
													}}
												/>
												<FilterOptionButton
													label={m['plugin.opsStatusStopped']({}, opts)}
													count={counts.stopped}
													active={statusFilter === 'stopped'}
													onClick={() => {
														setStatusFilter('stopped')
														setOpenFilterPopover(null)
													}}
												/>
												<FilterOptionButton
													label={m['plugin.opsStatusAttention']({}, opts)}
													count={counts.attention}
													active={statusFilter === 'attention'}
													onClick={() => {
														setStatusFilter('attention')
														setOpenFilterPopover(null)
													}}
												/>
											</div>
										</ColumnFilterPopover>
									}
								/>
								<ColumnHeaderCell
									columnKey="autoStart"
									label={autoStartColumnLabel}
									sortKey={sortKey}
									sortDir={sortDir}
									onToggleSort={toggleSort}
									locale={locale}
									filter={
										<ColumnFilterPopover
											columnLabel={autoStartColumnLabel}
											active={autoStartFilter !== 'all' || policyFilter !== 'all'}
											opened={openFilterPopover === 'autoStart'}
											onChange={(next) => setOpenFilterPopover(next ? 'autoStart' : null)}
											locale={locale}
										>
											<div className={classes.filterSection}>
												<FilterOptionButton
													label={m['plugin.opsAutoStartAll']({}, opts)}
													count={counts.all}
													active={autoStartFilter === 'all'}
													onClick={() => setAutoStartFilter('all')}
												/>
												<FilterOptionButton
													label={m['plugin.opsAutoStartOn']({}, opts)}
													count={counts.autoStartOn}
													active={autoStartFilter === 'on'}
													onClick={() => setAutoStartFilter('on')}
												/>
												<FilterOptionButton
													label={m['plugin.opsAutoStartOff']({}, opts)}
													count={counts.autoStartOff}
													active={autoStartFilter === 'off'}
													onClick={() => setAutoStartFilter('off')}
												/>
											</div>
											<div className={classes.filterDivider} />
											<div className={classes.filterSection}>
												<FilterOptionButton
													label={m['plugin.opsPolicyAll']({}, opts)}
													count={counts.all}
													active={policyFilter === 'all'}
													onClick={() => setPolicyFilter('all')}
												/>
												<FilterOptionButton
													label={m['plugin.opsPolicySaved']({}, opts)}
													count={counts.policySaved}
													active={policyFilter === 'saved'}
													onClick={() => setPolicyFilter('saved')}
												/>
												<FilterOptionButton
													label={m['plugin.opsPolicyHost']({}, opts)}
													count={counts.policyDeclared}
													active={policyFilter === 'declared'}
													onClick={() => setPolicyFilter('declared')}
												/>
												<FilterOptionButton
													label={m['plugin.opsPolicyDefault']({}, opts)}
													count={counts.policyDefault}
													active={policyFilter === 'default'}
													onClick={() => setPolicyFilter('default')}
												/>
											</div>
										</ColumnFilterPopover>
									}
								/>
								<ColumnHeaderCell
									columnKey="source"
									label={sourceColumnLabel}
									sortKey={sortKey}
									sortDir={sortDir}
									onToggleSort={toggleSort}
									locale={locale}
									filter={
										<ColumnFilterPopover
											columnLabel={sourceColumnLabel}
											active={sourceKindFilter !== 'all' || execModeFilter !== 'all'}
											opened={openFilterPopover === 'source'}
											onChange={(next) => setOpenFilterPopover(next ? 'source' : null)}
											locale={locale}
										>
											<div className={classes.filterSection}>
												<FilterOptionButton
													label={m['plugin.opsSourceAll']({}, opts)}
													count={counts.all}
													active={sourceKindFilter === 'all'}
													onClick={() => setSourceKindFilter('all')}
												/>
												{counts.sourceKinds.map(([kindLabel, count]) => (
													<FilterOptionButton
														key={kindLabel}
														label={kindLabel}
														count={count}
														active={sourceKindFilter === kindLabel}
														onClick={() => setSourceKindFilter(kindLabel)}
													/>
												))}
											</div>
											<div className={classes.filterDivider} />
											<div className={classes.filterSection}>
												<FilterOptionButton
													label={m['plugin.opsExecAll']({}, opts)}
													count={counts.all}
													active={execModeFilter === 'all'}
													onClick={() => setExecModeFilter('all')}
												/>
												{counts.execModes.map(([badgeLabel, count]) => (
													<FilterOptionButton
														key={badgeLabel}
														label={badgeLabel}
														count={count}
														active={execModeFilter === badgeLabel}
														onClick={() => setExecModeFilter(badgeLabel)}
													/>
												))}
											</div>
										</ColumnFilterPopover>
									}
								/>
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
										const canWriteAutoStart = Boolean(
											management && queryClient && statePolicy && autoStartPolicy?.canWrite,
										)
										const isAutoStartBusy = autoStartBusyRoute === plugin.route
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
														<Tooltip
															label={m['plugin.opsAutoStartReadOnly']({}, opts)}
															disabled={canWriteAutoStart}
														>
															<span className={classes.autoStartSwitchWrap}>
																<Switch
																	size="xs"
																	className={classes.autoStartSwitch}
																	checked={plugin.autoStart}
																	disabled={!canWriteAutoStart || isAutoStartBusy || batchBusy}
																	aria-label={m['plugin.opsAutoStartToggleAria'](
																		{ label: plugin.label },
																		opts,
																	)}
																	aria-busy={isAutoStartBusy || undefined}
																	label={
																		plugin.autoStart
																			? m['plugin.opsAutoStartOn']({}, opts)
																			: m['plugin.opsAutoStartOff']({}, opts)
																	}
																	onChange={(event) =>
																		void toggleAutoStart(plugin, event.currentTarget.checked)
																	}
																/>
															</span>
														</Tooltip>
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
				</div>
			</div>
		</div>
	)
}

export const Route = createFileRoute('/_workbench/plugins/')({
	validateSearch: validatePluginsIndexSearch,
	staticData: { worksplit: { title: '插件' } },
	component: PluginsIndexRoute,
})
