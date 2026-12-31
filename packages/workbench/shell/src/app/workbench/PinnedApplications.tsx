import { m } from '#i18n/messages'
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
import type { WorkbenchEntryLink } from '@pluxel/workbench'
import type { WorkbenchIconGlyphMap } from '@pluxel/workbench/client'
import { IconExternalLink, IconGripVertical, IconTrash } from '@tabler/icons-react'
import { useWorkbenchState } from '@worksplit/react'
import { useWorkbenchTargetSnapshot } from '../../workbench/runtime'
import { useOptionalAppLocale } from '../frames/AppLocaleProvider'
import { usePluginOverview } from '../plugins/pluginOverview'
import { findPluginByRoute, pluginAttention } from '../plugins/pluginOverviewModel'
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
	const session = useWorkspaceSession()
	const shortcuts = useWorkbenchState(session.workbench, () => session.sidebarShortcuts())
	const snapshot = useWorkbenchTargetSnapshot(null)
	const { overview } = usePluginOverview()
	const sensors = useSensors(
		useSensor(PointerSensor, { activationConstraint: { distance: 8 } }),
		useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
	)
	const rows = shortcuts.map((shortcut) => {
		const route = formatPluginNodeRoute(shortcut.target)
		const status = findPluginByRoute(overview, route)
		const attention = status ? pluginAttention(status, locale) : null
		const resolved = resolveWorkbenchEntryLink(shortcut, snapshot)
		return {
			id: sidebarShortcutId(shortcut),
			shortcut,
			resolved,
			pluginLabel: status?.label.text,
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
		<section className="plx-apps__pinned" aria-label={m['apps.pinnedToSidebar']({}, { locale })}>
			<Group justify="space-between" align="center" gap="xs" wrap="nowrap">
				<Title order={2} size="h4">
					{m['apps.pinnedToSidebar']({}, { locale })}
				</Title>
				{staleRows.length > 0 && (
					<Button
						size="compact-xs"
						variant="subtle"
						color="orange"
						leftSection={<IconTrash size={12} />}
						onClick={clearStale}
					>
						{m['apps.cleanStale']({ count: staleRows.length }, { locale })}
					</Button>
				)}
			</Group>
			<div className="plx-apps__pinned-scroll">
				{rows.length === 0 ? (
					<Text size="sm" c="dimmed">
						{m['apps.clickThePinIconNext']({}, { locale })}
					</Text>
				) : (
					<DndContext
						sensors={sensors}
						collisionDetection={closestCenter}
						modifiers={[restrictToVerticalAxis]}
						onDragEnd={move}
						accessibility={{
							screenReaderInstructions: {
								draggable: m['apps.pressSpaceToPickUp']({}, { locale }),
							},
							announcements: {
								onDragStart: ({ active }) =>
									m['apps.reordering'](
										{ value: rows.find((row) => row.id === active.id)?.resolved.label ?? '' },
										{ locale },
									),
								onDragOver: ({ over }) =>
									over
										? m['apps.movedToPosition'](
												{ value: rowIds.indexOf(String(over.id)) + 1 },
												{ locale },
											)
										: undefined,
								onDragEnd: ({ over }) =>
									over
										? m['apps.placedAtPosition'](
												{ value: rowIds.indexOf(String(over.id)) + 1 },
												{ locale },
											)
										: m['apps.reorderingCancelled']({}, { locale }),
								onDragCancel: () => m['apps.reorderingCancelled']({}, { locale }),
							},
						}}
					>
						<SortableContext items={rowIds} strategy={verticalListSortingStrategy}>
							<Stack role="list" aria-label={m['apps.pinnedApps']({}, { locale })} gap={0}>
								{rows.map((row) => (
									<SortableShortcut
										key={row.id}
										row={row}
										icons={snapshot.layout?.icons}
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
	icons,
	canReorder,
	onRemove,
}: {
	row: ShortcutRow
	icons?: WorkbenchIconGlyphMap
	canReorder: boolean
	onRemove(): void
}) {
	const locale = useOptionalAppLocale()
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
				aria-label={m['apps.reorder']({ label }, { locale })}
				title={canReorder ? m['apps.dragToReorder']({}, { locale }) : undefined}
			>
				<IconGripVertical size={17} aria-hidden />
			</ActionIcon>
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
						<WorkbenchEntryIcon icon={icon} icons={icons} />
					</Group>
				}
				title={[label, source, unavailable].filter(Boolean).join('\n')}
				onClick={href ? () => navigation.navigate(href) : undefined}
			>
				<Text component="span" size="sm" display="block" truncate="end">
					{label}
				</Text>
				{(unavailable ||
					shortcut.location ||
					(resolved.kind === 'tab' && resolved.ownerName && resolved.ownerName !== label)) && (
					<Text
						component="span"
						size="xs"
						c={unavailable ? 'orange' : 'dimmed'}
						display="block"
						truncate="end"
					>
						{unavailable ?? shortcut.location ?? resolved.ownerName}
					</Text>
				)}
			</Button>
			<SidebarPinButton label={label} pinned onToggle={onRemove} />
			{href && (
				<Tooltip label={m['apps.openInNewTab']({}, { locale })}>
					<ActionIcon
						size="sm"
						variant="subtle"
						color="gray"
						className="plx-apps__pinned-newTab"
						aria-label={m['apps.openInNewTab2']({ label }, { locale })}
						onClick={() => navigation.openTab({ path: href, title: label })}
					>
						<IconExternalLink size={14} aria-hidden />
					</ActionIcon>
				</Tooltip>
			)}
			{pluginLabel && <PluginConfigurationButton owner={shortcut.target} label={pluginLabel} />}
		</Group>
	)
}
