import { m } from '#i18n/messages'
import { CatalogTooltip } from '../components/CatalogTooltip'
/** Plugin catalog layout, selection, filtering and drag-and-drop organization. */

import { pluginDefinitionIndexKey } from '@pluxel/core'
import { closestCorners, DndContext, DragOverlay, MeasuringStrategy } from '@dnd-kit/core'
import { restrictToVerticalAxis } from '@dnd-kit/modifiers'
import { SortableContext, verticalListSortingStrategy } from '@dnd-kit/sortable'
import { ActionIcon, Alert, Badge, Box, Card, ScrollArea, Stack, Text } from '@mantine/core'
import { IconArrowsShuffle, IconFolderMinus, IconFolders } from '@tabler/icons-react'
import {
	useCallback,
	useEffect,
	useMemo,
	useState,
	type ComponentPropsWithoutRef,
	type ComponentType,
	type CSSProperties,
	type ReactNode,
} from 'react'
import {
	DEFAULT_STATUS_FILTER,
	type StatusFilterState,
	hasActiveSearchTokens,
	hasActiveStatusFilter,
	matchesGroupSearch,
	matchesPluginSearch,
} from '../filterModel'
import { parseSearchTokens } from '../searchTokens'
import { useOptionalAppLocale } from '../../../frames/AppLocaleProvider'
import { DroppableContainer } from './components/DroppableContainer'
import { FlatPluginList } from './components/FlatPluginList'
import { GroupEditorModal } from './components/GroupEditorModal'
import { GroupPlacementModal } from './components/GroupPlacementModal'
import { GroupCard } from './components/GroupCard'
import { SortableRow, type PluginQuickAction } from './components/SortableRow'
import { cid, iid } from './controllerModel'
import { DENSITY, type Density } from './constants'
import type { GroupConfig, PluginStatuses } from './types'
import { areGroupsEqual } from '../catalogOverview'
import { COLLAPSE_STORAGE_KEY, readCollapsedState } from './organizerModel'
import { movePluginIdsToTarget, sortPluginIdsByOrder } from './groupOperations'
import { usePluginOrganizerDnd } from './usePluginOrganizerDnd'
import { usePluginSelectionController } from './usePluginSelectionController'

export type { GroupConfig, PluginStatus, PluginStatuses } from './types'

type Props = {
	statuses: PluginStatuses
	groups: GroupConfig[]
	onGroupsChange: (groups: GroupConfig[]) => void
	onResetGroups?: () => void
	filterQuery?: string
	statusFilter?: StatusFilterState
	LinkComponent?: ComponentType<
		{
			to: string
			children: ReactNode
		} & Omit<ComponentPropsWithoutRef<'a'>, 'href'>
	>
	activeId?: string | null
	activeIds?: string[]
	selectedIds?: string[]
	onSelectedIdsChange?: (ids: string[]) => void
	onQuickAction?: (pid: string, action: PluginQuickAction) => void
	busyIds?: ReadonlySet<string>
	/** 紧凑度：默认 'compact' */
	density?: Density
	/** 暂停拖放和分组提交，已打开的弹窗保留草稿。 */
	locked?: boolean
	refreshError?: ReactNode
	/** 允许外部容器传样式以确保 100% 高度环境 */
	className?: string
	style?: CSSProperties
}

const COMPACT_UNGROUPED_MAX_ITEMS = 2
// Card border (2) + card padding (12) + section header with its margin (34), plus slack.
const COMPACT_UNGROUPED_CHROME_HEIGHT = 50
const MIN_SECTION_HEIGHT = 72

export function PluginOrganizer({
	statuses,
	groups,
	onGroupsChange,
	onResetGroups,
	filterQuery = '',
	statusFilter,
	LinkComponent,
	activeId: propActiveId = null,
	activeIds,
	selectedIds: controlledSelectedIds,
	onSelectedIdsChange,
	onQuickAction,
	busyIds,
	density = 'compact',
	locked = false,
	refreshError,
	className,
	style,
}: Props) {
	const locale = useOptionalAppLocale()
	const dh = DENSITY[density]
	const effectiveStatusFilter = statusFilter ?? DEFAULT_STATUS_FILTER
	const searchTokens = useMemo(() => parseSearchTokens(filterQuery), [filterQuery])
	const hasStatusFilter = hasActiveStatusFilter(effectiveStatusFilter)

	const allIds = useMemo(() => Object.keys(statuses), [statuses])
	const expandFamilies = useCallback(
		(ids: string[]) => {
			const definitions = new Set(
				ids
					.map((id) => statuses[id])
					.filter(Boolean)
					.map((status) => pluginDefinitionIndexKey(status.address.definition)),
			)
			return allIds.filter((id) =>
				definitions.has(pluginDefinitionIndexKey(statuses[id]!.address.definition)),
			)
		},
		[allIds, statuses],
	)
	// Only the order of ungrouped rows is local. Group membership and order come
	// from the latest submitted layout, or the confirmed catalog when the queue drains.
	const [localOrder, setLocalOrder] = useState<string[]>([])
	const ungroupedOrder = useMemo(() => {
		const available = new Set(allIds)
		for (const group of groups) for (const id of group.pluginIds) available.delete(id)
		return [...localOrder.filter((id) => available.delete(id)), ...available]
	}, [allIds, groups, localOrder])
	const [collapsed, setCollapsed] = useState<Record<string, boolean>>(() => readCollapsedState())
	// The dialog borrows its opening layout. Status-only refreshes may replace the array.
	const [dialog, setDialog] = useState<{ kind: 'edit' | 'move'; groups: GroupConfig[] }>()
	const layoutChanged = dialog !== undefined && !areGroupsEqual(dialog.groups, groups)
	const notice =
		refreshError ??
		(layoutChanged ? (
			<Alert color="yellow">{m['catalog.groupsChanged']({}, { locale })}</Alert>
		) : null)

	// 过滤（混合：组名 or 插件 name/ID + 语法）
	const isFiltering = hasActiveSearchTokens(searchTokens) || hasStatusFilter
	const pluginMatch = useCallback(
		(id: string) => matchesPluginSearch(statuses[id], searchTokens, effectiveStatusFilter),
		[effectiveStatusFilter, searchTokens, statuses],
	)

	// Without filters this list is the ungrouped area. Filtering combines matches in display order.
	const listIds = useMemo(() => {
		const ids = ungroupedOrder.filter(pluginMatch)
		if (isFiltering) {
			for (const group of groups) {
				const matchedGroup = matchesGroupSearch(group.name, searchTokens)
				for (const id of group.pluginIds) if (matchedGroup || pluginMatch(id)) ids.push(id)
			}
		}
		return ids
	}, [ungroupedOrder, groups, isFiltering, pluginMatch, searchTokens])
	const running = useMemo(
		() => listIds.filter((id) => statuses[id]?.lifecycleState === 'running').length,
		[listIds, statuses],
	)

	// 折叠状态清洗 + 持久化
	useEffect(() => {
		setCollapsed((prev) => {
			const allow = new Set(groups.map((g) => g.groupId))
			let changed = false
			const next: Record<string, boolean> = {}
			for (const key of Object.keys(prev)) {
				if (allow.has(key) && prev[key]) {
					next[key] = true
				} else if (!allow.has(key)) {
					changed = true
				}
			}
			return changed ? next : prev
		})
	}, [groups])

	useEffect(() => {
		if (typeof window === 'undefined') return
		try {
			const collapsedKeys = Object.keys(collapsed).filter((key) => collapsed[key])
			window.localStorage.setItem(COLLAPSE_STORAGE_KEY, JSON.stringify(collapsedKeys))
		} catch (error) {
			console.warn('[PluginOrganizer] Failed to persist collapse state', error)
		}
	}, [collapsed])

	const moveRows = useCallback(
		(next: GroupConfig[], ungrouped: string[]) => {
			if (locked) return
			setLocalOrder(ungrouped)
			if (!areGroupsEqual(groups, next)) onGroupsChange(next)
		},
		[groups, locked, onGroupsChange],
	)

	const toggleGroupCollapse = useCallback((groupId: string) => {
		setCollapsed((prev) => {
			if (prev[groupId]) {
				const next = { ...prev }
				delete next[groupId]
				return next
			}
			return { ...prev, [groupId]: true }
		})
	}, [])

	const {
		activeSet,
		containerRef,
		focusedId,
		handleBackgroundClick,
		handleKeyDown,
		handleRowSelect,
		selectOnly,
		selectedIds,
		selectedSet,
	} = usePluginSelectionController({
		activeId: propActiveId,
		activeIds,
		allIds,
		controlledSelectedIds,
		onSelectedIdsChange,
		visibleGroups: isFiltering ? [] : groups,
		collapsedGroups: collapsed,
		ungroupedDisplayOrder: listIds,
		onMoveSelection: () => setDialog({ kind: 'move', groups }),
		onMoveToUngrouped: () => moveSelectedPlugins('ROOT_UNGROUPED'),
		locked,
	})

	const selectedCount = selectedIds.length
	const moveSelectedPlugins = useCallback(
		(targetGroupId: string) => {
			if (locked || layoutChanged || selectedIds.length === 0) return
			const orderedPluginIds = sortPluginIdsByOrder(
				expandFamilies(selectedIds),
				groups,
				ungroupedOrder,
			)
			const nextState = movePluginIdsToTarget({
				groups,
				ungroupedOrder,
				pluginIds: orderedPluginIds,
				targetGroupId,
			})
			moveRows(nextState.groups, nextState.ungroupedOrder)
			setDialog(undefined)
		},
		[expandFamilies, groups, layoutChanged, locked, moveRows, selectedIds, ungroupedOrder],
	)

	const {
		dragActiveId,
		groupIdsSortable,
		handleDragCancel,
		handleDragEnd,
		handleDragStart,
		sensors,
	} = usePluginOrganizerDnd({
		groups,
		expandFamilies,
		ungroupedOrder,
		selectedIds,
		selectedSet,
		selectOnly,
		moveRows,
	})

	const renderRow = (id: string) => (
		<SortableRow
			key={id}
			pid={id}
			status={statuses[id]}
			selected={selectedSet.has(id)}
			active={activeSet.has(id)}
			onSelect={handleRowSelect}
			onQuickAction={onQuickAction}
			quickBusy={busyIds?.has(id)}
			LinkComp={LinkComponent}
			dragDisabled={isFiltering || locked}
			focused={focusedId === id}
			dh={dh}
			sortableId={iid(id)}
		/>
	)
	const organizerGridRows = useMemo(() => {
		if (groups.length === 0 || isFiltering) return 'minmax(0, 1fr)'
		if (listIds.length <= COMPACT_UNGROUPED_MAX_ITEMS) {
			const compactHeight = COMPACT_UNGROUPED_CHROME_HEIGHT + Math.max(1, listIds.length) * dh.rowH
			return `${compactHeight}px minmax(0, 1fr)`
		}

		const groupedRows = groups.reduce(
			(total, group) => total + 1 + (collapsed[group.groupId] ? 0 : group.pluginIds.length),
			0,
		)
		return `minmax(${MIN_SECTION_HEIGHT}px, ${listIds.length}fr) minmax(${MIN_SECTION_HEIGHT}px, ${Math.max(1, groupedRows)}fr)`
	}, [collapsed, dh.rowH, groups, isFiltering, listIds.length])

	return (
		<DndContext
			sensors={sensors}
			collisionDetection={closestCorners}
			modifiers={[restrictToVerticalAxis]}
			measuring={{ droppable: { strategy: MeasuringStrategy.Always } }}
			onDragStart={handleDragStart}
			onDragEnd={handleDragEnd}
			onDragCancel={handleDragCancel}
		>
			{/* 根：有分组时分配双区高度，否则让唯一列表占满。 */}
			<Box
				ref={containerRef}
				className={className}
				tabIndex={0}
				style={{
					display: 'grid',
					gridTemplateRows: organizerGridRows,
					gap: 8,
					minHeight: 0,
					height: '100%',
					...style,
				}}
				onClick={handleBackgroundClick}
				onKeyDown={handleKeyDown}
				aria-label="插件列表与分组"
			>
				{/* 默认显示未分组；无分组时即为完整插件列表。 */}
				<Card
					className="plx-pluginCatalog__sectionCard"
					bg="transparent"
					shadow="none"
					radius="sm"
					p={6}
					style={{
						minWidth: 0,
						minHeight: 0,
						display: 'flex',
						flexDirection: 'column',
						overflow: 'hidden',
					}}
				>
					<div className="plx-pluginCatalog__sectionHeader">
						<div className="plx-pluginCatalog__sectionHeading">
							<Text size="xs" className="plx-pluginCatalog__sectionTitle">
								{isFiltering
									? m['catalog.filtered']({}, { locale })
									: groups.length > 0
										? m['catalog.ungrouped']({}, { locale })
										: m['catalog.allPlugins']({}, { locale })}
							</Text>
							<Text
								size="xs"
								className="plx-pluginCatalog__sectionMetric"
								title={
									isFiltering
										? m['catalog.runningOfResults'](
												{ flatVisibleRunning: running, count: listIds.length },
												{ locale },
											)
										: m['catalog.runningOfPlugins'](
												{ visibleUngroupedRunning: running, count: listIds.length },
												{ locale },
											)
								}
							>
								{running}/{listIds.length}
							</Text>
						</div>
						<Box className="plx-pluginCatalog__sectionActions">
							<CatalogTooltip label={m['catalog.editGroups']({}, { locale })} withinPortal>
								<ActionIcon
									aria-label={m['catalog.editGroups']({}, { locale })}
									size="sm"
									variant="subtle"
									disabled={locked || isFiltering}
									onClick={() => setDialog({ kind: 'edit', groups })}
								>
									<IconFolders size={14} />
								</ActionIcon>
							</CatalogTooltip>
							{selectedCount > 0 ? (
								<>
									<CatalogTooltip
										label={m['catalog.moveToGroup']({}, { locale })}
										withinPortal
										withArrow
									>
										<ActionIcon
											size="sm"
											variant="light"
											onClick={() => setDialog({ kind: 'move', groups })}
											disabled={locked}
											aria-label={m['catalog.groupPlacementTitle']({}, { locale })}
										>
											<IconArrowsShuffle size={14} />
										</ActionIcon>
									</CatalogTooltip>
									<CatalogTooltip
										label={m['catalog.moveToUngrouped']({}, { locale })}
										withinPortal
										withArrow
									>
										<ActionIcon
											size="sm"
											variant="light"
											onClick={() => moveSelectedPlugins('ROOT_UNGROUPED')}
											disabled={locked}
											aria-label={m['catalog.moveToUngrouped']({}, { locale })}
										>
											<IconFolderMinus size={14} />
										</ActionIcon>
									</CatalogTooltip>
								</>
							) : null}
						</Box>
					</div>

					{isFiltering ? (
						<FlatPluginList
							ids={listIds}
							focusedId={focusedId}
							renderRow={renderRow}
							rowHeight={dh.rowH}
							emptyLabel={m['catalog.noMatchingPlugins']({}, { locale })}
							listLabel={m['catalog.filteredPlugins']({}, { locale })}
						/>
					) : (
						<DroppableContainer
							id={cid('ROOT_UNGROUPED')}
							disabled={locked}
							minDropHeight={listIds.length > 0 ? 0 : dh.rowH}
							style={{
								flex: 1,
								minHeight: 0,
								overflowY: 'auto',
								overflowX: 'hidden',
								paddingRight: 4,
							}}
						>
							<SortableContext items={listIds.map(iid)} strategy={verticalListSortingStrategy}>
								<Stack
									gap={0}
									align="stretch"
									role="list"
									aria-label={
										groups.length > 0
											? m['catalog.ungroupedPlugins']({}, { locale })
											: m['catalog.allPlugins']({}, { locale })
									}
								>
									{listIds.map(renderRow)}
								</Stack>
							</SortableContext>
						</DroppableContainer>
					)}
				</Card>

				{/* 分类只在可编辑且实际存在时占用空间。 */}
				{groups.length > 0 && !isFiltering ? (
					<Card
						className="plx-pluginCatalog__sectionCard"
						bg="transparent"
						shadow="none"
						radius="sm"
						p={6}
						style={{
							minHeight: 0,
							minWidth: 0,
							overflow: 'hidden',
							display: 'flex',
							flexDirection: 'column',
						}}
					>
						<Stack gap={2} style={{ minHeight: 0, minWidth: 0, overflow: 'hidden' }}>
							<div className="plx-pluginCatalog__sectionHeader">
								<div className="plx-pluginCatalog__sectionHeading">
									<Text size="xs" className="plx-pluginCatalog__sectionTitle">
										{m['catalog.groups']({}, { locale })}
									</Text>
									<Text size="xs" className="plx-pluginCatalog__sectionMetric">
										{m['home.label']({ count: groups.length }, { locale })}
									</Text>
								</div>
							</div>

							<ScrollArea
								type="auto"
								offsetScrollbars
								scrollbarSize={4}
								style={{ flex: 1, minHeight: 0, maxHeight: '100%' }}
								viewportProps={{ style: { paddingRight: 2, paddingBottom: 2 } }}
							>
								<Box style={{ minWidth: 0 }}>
									<SortableContext items={groupIdsSortable} strategy={verticalListSortingStrategy}>
										<Stack gap={2} align="stretch" py={2}>
											{groups.map((group) => (
												<GroupCard
													key={group.groupId}
													group={group}
													statuses={statuses}
													renderRow={renderRow}
													isCollapsed={!!collapsed[group.groupId]}
													toggleCollapse={() => toggleGroupCollapse(group.groupId)}
													rowHeight={dh.rowH}
													locked={locked}
												/>
											))}
										</Stack>
									</SortableContext>
								</Box>
							</ScrollArea>
						</Stack>
					</Card>
				) : null}
			</Box>

			{/* 小芯片 Overlay：不挡视线 */}
			<DragOverlay dropAnimation={null}>
				{dragActiveId ? (
					<div style={{ pointerEvents: 'none', marginTop: 6, marginLeft: 6, opacity: 0.9 }}>
						<Badge variant="filled" size="sm">
							+{Math.max(1, selectedIds.length)}
						</Badge>
					</div>
				) : null}
			</DragOverlay>
			{dialog?.kind === 'edit' && (
				<GroupEditorModal
					groups={dialog.groups}
					disabled={locked || layoutChanged}
					notice={notice}
					onReset={
						onResetGroups
							? () => {
									setDialog(undefined)
									onResetGroups()
								}
							: undefined
					}
					onClose={() => setDialog(undefined)}
					onSubmit={(next) => {
						onGroupsChange(next)
						setDialog(undefined)
					}}
				/>
			)}
			{dialog?.kind === 'move' && (
				<GroupPlacementModal
					count={selectedCount}
					groups={dialog.groups}
					disabled={locked || layoutChanged}
					notice={notice}
					onClose={() => setDialog(undefined)}
					onSubmit={moveSelectedPlugins}
				/>
			)}
		</DndContext>
	)
}
