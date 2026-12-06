import {
	closestCenter,
	DndContext,
	KeyboardSensor,
	PointerSensor,
	useSensor,
	useSensors,
	type DragEndEvent,
} from '@dnd-kit/core'
import { restrictToVerticalAxis } from '@dnd-kit/modifiers'
import {
	SortableContext,
	sortableKeyboardCoordinates,
	useSortable,
	verticalListSortingStrategy,
} from '@dnd-kit/sortable'
import { ActionIcon, Button, Group, Stack, Text, Title, Tooltip } from '@mantine/core'
import { formatPluginNodeRoute } from '@pluxel/core'
import type { WorkbenchEntryLink } from '@pluxel/workbench/client'
import { IconExternalLink, IconGripVertical, IconTrash } from '@tabler/icons-react'
import { useWorkbenchState } from '@worksplit/react'
import { useWorkbenchTargetSnapshot } from '../../workbench/runtime'
import { useOptionalAppLocale } from '../frames/AppLocaleProvider'
import { usePluginOverview } from '../plugins/pluginOverview'
import { pluginAttention } from '../plugins/pluginOverviewModel'
import { useWorkbenchNavigation } from './context'
import { PluginConfigurationButton } from './PluginConfigurationButton'
import { SidebarPinButton } from './SidebarPinButton'
import { resolveWorkbenchEntryLink, sidebarShortcutId } from '../../workbench/entry-link'
import { useWorkspaceSession } from './workspaceContext'
import { WorkbenchEntryIcon } from './WorkbenchEntryIcon'

type ShortcutRow = {
	id: string
	shortcut: WorkbenchEntryLink
	resolved: ReturnType<typeof resolveWorkbenchEntryLink>
	pluginLabel?: string
	statusTone?: string
}

export function PinnedApplications() {
	const locale = useOptionalAppLocale()
	const isEn = locale === 'en'
	const session = useWorkspaceSession()
	const shortcuts = useWorkbenchState(session.workbench, () => session.sidebarShortcuts())
	const snapshot = useWorkbenchTargetSnapshot(null)
	const { overview } = usePluginOverview()
	const statusByRoute = new Map(overview?.status.statuses.map((entry) => [entry.route, entry]))
	const sensors = useSensors(
		useSensor(PointerSensor, { activationConstraint: { distance: 8 } }),
		useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
	)
	const rows = shortcuts.map((shortcut) => {
		const route = formatPluginNodeRoute(shortcut.target)
		const status = statusByRoute.get(route)
		const attention = status ? pluginAttention(status, locale) : null
		const resolved = resolveWorkbenchEntryLink(shortcut, snapshot)
		return {
			id: sidebarShortcutId(shortcut),
			shortcut,
			resolved,
			pluginLabel: status?.label,
			statusTone: resolved.unavailable ? 'error' : (attention?.tone ?? status?.lifecycleState),
		}
	})
	const staleRows = rows.filter((row) => Boolean(row.resolved.unavailable))
	const clearStale = () => {
		void Promise.all(staleRows.map((row) => session.setSidebarShortcut(row.shortcut, false))).catch(
			(error: unknown) => session.report(error),
		)
	}
	const rowIds = rows.map(({ id }) => id)
	const move = ({ active, over }: DragEndEvent) => {
		if (!over) return
		void session
			.moveSidebarShortcut(String(active.id), String(over.id))
			.catch((error: unknown) => session.report(error))
	}

	return (
		<section className="plx-apps__pinned" aria-label={isEn ? 'Pinned to sidebar' : '已固定到侧栏'}>
			<Group justify="space-between" align="center" gap="xs" wrap="nowrap">
				<Title order={2} size="h4">
					{isEn ? 'Pinned to sidebar' : '已固定到侧栏'}
				</Title>
				{staleRows.length > 0 && (
					<Button
						size="compact-xs"
						variant="subtle"
						color="orange"
						leftSection={<IconTrash size={12} />}
						onClick={clearStale}
					>
						{isEn ? `Clean stale (${staleRows.length})` : `清理失效 (${staleRows.length})`}
					</Button>
				)}
			</Group>
			<div className="plx-apps__pinned-scroll">
				{rows.length === 0 ? (
					<Text size="sm" c="dimmed">
						{isEn
							? 'Click the pin icon next to an app to pin it to the sidebar.'
							: '点击应用名称前的图钉，将应用固定到侧栏。'}
					</Text>
				) : (
					<DndContext
						sensors={sensors}
						collisionDetection={closestCenter}
						modifiers={[restrictToVerticalAxis]}
						onDragEnd={move}
						accessibility={{
							screenReaderInstructions: {
								draggable: isEn
									? 'Press Space to pick up or drop, Up/Down arrows to move, Escape to cancel.'
									: '按空格键提起或放下，用上下方向键移动，按 Esc 取消。',
							},
							announcements: {
								onDragStart: ({ active }) =>
									isEn
										? `Reordering ${rows.find((row) => row.id === active.id)?.resolved.label ?? ''}`
										: `开始排序 ${rows.find((row) => row.id === active.id)?.resolved.label ?? ''}`,
								onDragOver: ({ over }) =>
									over
										? isEn
											? `Moved to position ${rowIds.indexOf(String(over.id)) + 1}`
											: `移至第 ${rowIds.indexOf(String(over.id)) + 1} 项`
										: undefined,
								onDragEnd: ({ over }) =>
									over
										? isEn
											? `Placed at position ${rowIds.indexOf(String(over.id)) + 1}`
											: `已放在第 ${rowIds.indexOf(String(over.id)) + 1} 项`
										: isEn
											? 'Reordering cancelled'
											: '已取消排序',
								onDragCancel: () => (isEn ? 'Reordering cancelled' : '已取消排序'),
							},
						}}
					>
						<SortableContext items={rowIds} strategy={verticalListSortingStrategy}>
							<Stack role="list" aria-label={isEn ? 'Pinned apps' : '已固定的应用'} gap={0}>
								{rows.map((row) => (
									<SortableShortcut
										key={row.id}
										row={row}
										canReorder={rows.length > 1}
										onRemove={() =>
											void session
												.setSidebarShortcut(row.shortcut, false)
												.catch((error: unknown) => session.report(error))
										}
									/>
								))}
							</Stack>
						</SortableContext>
					</DndContext>
				)}
			</div>
		</section>
	)
}

function SortableShortcut({
	row: { id, shortcut, resolved, pluginLabel, statusTone },
	canReorder,
	onRemove,
}: {
	row: ShortcutRow
	canReorder: boolean
	onRemove(): void
}) {
	const locale = useOptionalAppLocale()
	const isEn = locale === 'en'
	const navigation = useWorkbenchNavigation()
	const {
		attributes,
		listeners,
		setNodeRef,
		setActivatorNodeRef,
		transform,
		transition,
		isDragging,
	} = useSortable({ id, disabled: !canReorder })
	const { label, icon, href, unavailable } = resolved
	const source = [
		shortcut.target.definition.exportName,
		shortcut.target.variant === 'fork' ? shortcut.target.forkId : undefined,
		shortcut.location,
	]
		.filter(Boolean)
		.join(' · ')
	return (
		<Group
			ref={setNodeRef}
			role="listitem"
			wrap="nowrap"
			gap={2}
			bg={isDragging ? 'var(--plx-selected-bg)' : undefined}
			style={{
				position: 'relative',
				zIndex: isDragging ? 1 : undefined,
				borderRadius: 'var(--mantine-radius-sm)',
				transform: transform ? `translateY(${transform.y}px)` : undefined,
				transition,
			}}
		>
			<ActionIcon
				ref={setActivatorNodeRef}
				variant="subtle"
				color="gray"
				size="md"
				style={{
					touchAction: 'none',
					cursor: canReorder ? (isDragging ? 'grabbing' : 'grab') : undefined,
				}}
				{...attributes}
				{...listeners}
				disabled={!canReorder}
				aria-label={isEn ? `Reorder ${label}` : `排序 ${label}`}
				title={canReorder ? (isEn ? 'Drag to reorder' : '拖动排序') : undefined}
			>
				<IconGripVertical size={17} aria-hidden />
			</ActionIcon>
			<SidebarPinButton label={label} pinned onToggle={onRemove} />
			<Button
				variant="subtle"
				justify="start"
				className="plx-apps__pinned-link"
				aria-label={label}
				aria-disabled={!href || undefined}
				leftSection={
					<Group gap={6} wrap="nowrap">
						{statusTone ? (
							<span
								className="plx-workspace-navigation__status"
								data-tone={statusTone}
								aria-hidden
							/>
						) : null}
						<WorkbenchEntryIcon icon={icon} />
					</Group>
				}
				title={[label, source, unavailable].filter(Boolean).join('\n')}
				onClick={href ? () => navigation.navigate(href) : undefined}
			>
				<Text component="span" size="sm" display="block" truncate="end">
					{label}
				</Text>
				{(unavailable || shortcut.location) && (
					<Text
						component="span"
						size="xs"
						c={unavailable ? 'orange' : 'dimmed'}
						display="block"
						truncate="end"
					>
						{unavailable ?? shortcut.location}
					</Text>
				)}
			</Button>
			{href && (
				<Tooltip label={isEn ? 'Open in new tab' : '在新标签页打开'}>
					<ActionIcon
						size="sm"
						variant="subtle"
						color="gray"
						className="plx-apps__pinned-newTab"
						aria-label={isEn ? `Open ${label} in new tab` : `在新标签页打开 ${label}`}
						onClick={() => navigation.openTab({ path: href, title: label })}
					>
						<IconExternalLink size={14} aria-hidden />
					</ActionIcon>
				</Tooltip>
			)}
			{pluginLabel && (
				<PluginConfigurationButton owner={shortcut.target} label={pluginLabel} appearance="tag" />
			)}
		</Group>
	)
}
