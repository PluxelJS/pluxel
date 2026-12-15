import { m } from '#i18n/messages'
import { CatalogTooltip } from '../../components/CatalogTooltip'
import { SortableContext, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable'
import { ActionIcon, Box, Collapse, Flex, Group, Stack, Text } from '@mantine/core'
import { IconChevronDown, IconChevronRight, IconGripVertical } from '@tabler/icons-react'
import { useMemo, type ReactNode } from 'react'
import { useOptionalAppLocale } from '../../../../frames/AppLocaleProvider'
import { cid, gid, iid } from '../controllerModel'
import type { GroupConfig, PluginStatuses } from '../types'
import { DroppableContainer } from './DroppableContainer'

type Props = {
	group: GroupConfig
	statuses: PluginStatuses
	renderRow: (id: string) => ReactNode
	isCollapsed: boolean
	toggleCollapse: () => void
	rowHeight: number
	locked: boolean
}

export function GroupCard({
	group,
	statuses,
	renderRow,
	isCollapsed,
	toggleCollapse,
	rowHeight,
	locked,
}: Props) {
	const { pluginIds } = group
	const { attributes, listeners, setNodeRef, transform, transition } = useSortable({
		id: gid(group.groupId),
		disabled: locked,
		animateLayoutChanges: () => false,
	})

	const stat = useMemo(
		() => ({
			total: pluginIds.length,
			running: pluginIds.filter((id) => statuses[id]?.lifecycleState === 'running').length,
		}),
		[pluginIds, statuses],
	)
	const locale = useOptionalAppLocale()
	const opts = { locale }
	const collapseLabel = isCollapsed
		? m['catalog.expandGroup']({}, opts)
		: m['catalog.collapseGroup']({}, opts)
	const unnamedGroup = m['catalog.unnamedGroup']({}, { locale })
	const groupStatLabel = m['catalog.runningTotal'](
		{ running: stat.running, total: stat.total },
		{ locale },
	)

	return (
		<Box
			ref={setNodeRef}
			className="plx-pluginCatalog__group"
			style={{
				transform: transform ? `translate3d(${transform.x}px, ${transform.y}px, 0)` : undefined,
				transition: transition ?? 'opacity 120ms ease-out',
				minWidth: 0,
				padding: '6px 0 0',
			}}
			role="group"
			aria-label={m['catalog.groupAriaLabel'](
				{ name: group.name || m['catalog.unnamed']({}, opts) },
				opts,
			)}
		>
			<Flex
				align="center"
				gap={2}
				justify="space-between"
				style={{ minWidth: 0, paddingInline: '6px 4px' }}
			>
				<button
					type="button"
					onClick={toggleCollapse}
					aria-expanded={!isCollapsed}
					aria-label={`${collapseLabel} ${group.name || unnamedGroup}`}
					style={{
						display: 'flex',
						alignItems: 'center',
						gap: 4,
						flex: 1,
						minWidth: 0,
						padding: '2px 4px',
						border: 0,
						background: 'transparent',
						cursor: 'pointer',
						textAlign: 'left',
						color: 'inherit',
						borderRadius: 'var(--mantine-radius-xs)',
					}}
				>
					<span
						aria-hidden
						style={{
							display: 'inline-flex',
							flexShrink: 0,
							color: 'var(--mantine-color-dimmed)',
						}}
					>
						{isCollapsed ? <IconChevronRight size={13} /> : <IconChevronDown size={13} />}
					</span>
					<Box style={{ minWidth: 0, flex: 1 }}>
						<CatalogTooltip label={group.name || unnamedGroup} withinPortal withArrow>
							<Text
								fw={600}
								size="xs"
								style={{
									whiteSpace: 'nowrap',
									overflow: 'hidden',
									textOverflow: 'ellipsis',
									color: 'var(--mantine-color-text)',
								}}
							>
								{group.name || unnamedGroup}
							</Text>
						</CatalogTooltip>
					</Box>
					<CatalogTooltip label={groupStatLabel} withinPortal withArrow>
						<Text
							component="span"
							size="xs"
							c="dimmed"
							style={{ flexShrink: 0 }}
							aria-label={groupStatLabel}
						>
							{stat.total}
						</Text>
					</CatalogTooltip>
				</button>

				<Group gap={2} align="center" wrap="nowrap" style={{ flexShrink: 0 }}>
					<CatalogTooltip
						label={
							locked ? m['catalog.syncing']({}, { locale }) : m['catalog.dragGroup']({}, { locale })
						}
						withinPortal
						withArrow
					>
						<ActionIcon
							size="xs"
							variant="subtle"
							aria-label={m['catalog.dragGroup']({}, { locale })}
							data-drag-handle
							style={{
								width: 22,
								height: 22,
								touchAction: 'none',
								cursor: locked ? 'not-allowed' : 'grab',
								flexShrink: 0,
							}}
							{...listeners}
							{...attributes}
							disabled={locked}
						>
							<IconGripVertical size={15} />
						</ActionIcon>
					</CatalogTooltip>
				</Group>
			</Flex>

			<DroppableContainer
				id={cid(group.groupId)}
				disabled={locked}
				minDropHeight={isCollapsed ? 10 : rowHeight}
			>
				<Collapse expanded={!isCollapsed}>
					<SortableContext items={pluginIds.map(iid)} strategy={verticalListSortingStrategy}>
						<Stack
							gap={0}
							mt={6}
							align="stretch"
							role="list"
							aria-label={m['catalog.pluginList']({}, { locale })}
						>
							{pluginIds.map(renderRow)}
						</Stack>
					</SortableContext>
				</Collapse>
			</DroppableContainer>
		</Box>
	)
}
