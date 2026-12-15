import { m } from '#i18n/messages'
import { CatalogTooltip } from '../../components/CatalogTooltip'
import { useSortable } from '@dnd-kit/sortable'
import {
	ActionIcon,
	Anchor,
	Box,
	Text,
	useComputedColorScheme,
	useMantineTheme,
	rgba,
} from '@mantine/core'
import {
	IconAlertTriangle,
	IconGripVertical,
	IconPlayerPlay,
	IconPlayerStop,
	IconRotateClockwise,
	IconTerminal2,
} from '@tabler/icons-react'
import type { UniqueIdentifier } from '@dnd-kit/core'
import {
	memo,
	type ComponentPropsWithoutRef,
	type ComponentType,
	type MouseEvent,
	type ReactNode,
} from 'react'
import { useOptionalAppLocale } from '../../../../frames/AppLocaleProvider'
import type { PluginStatus } from '../types'
import type { RowDensity } from '../constants'

export type PluginQuickAction = 'start' | 'restart' | 'stop' | 'logs'

type LinkLikeProps = {
	to: string
	children: ReactNode
} & Omit<ComponentPropsWithoutRef<'a'>, 'href'>

export type SortableRowProps = {
	pid: string
	status: PluginStatus | undefined
	selected: boolean
	active: boolean
	focused: boolean
	onSelect: (e: MouseEvent, pid: string, mode?: 'click' | 'context' | 'toggle') => void
	onQuickAction?: (pid: string, action: PluginQuickAction) => void
	quickBusy?: boolean
	LinkComp?: ComponentType<LinkLikeProps>
	dragDisabled: boolean
	dh: RowDensity
	sortableId: UniqueIdentifier
}

const SortableRowComponent = ({
	pid,
	status,
	selected,
	active,
	focused,
	onSelect,
	onQuickAction,
	quickBusy = false,
	LinkComp,
	dragDisabled,
	dh,
	sortableId,
}: SortableRowProps) => {
	const locale = useOptionalAppLocale()
	const opts = { locale }
	const theme = useMantineTheme()
	const scheme = useComputedColorScheme('light', { getInitialValueInEffect: true })
	const isDark = scheme === 'dark'
	const rowGap = dh.rowH <= 26 ? 4 : 6
	const handleSize = dh.rowH <= 26 ? 16 : 20
	const handleIconSize = dh.rowH <= 26 ? 14 : 16

	const rowBackground = active
		? 'var(--plx-selected-bg)'
		: selected
			? 'var(--plx-selected-inactive-bg)'
			: undefined
	const rowColorValue = 'var(--mantine-color-text)'
	const name = status?.name ?? pid
	const running = status?.lifecycleState === 'running'
	const presentation = status?.presentation
	const statusColor =
		presentation?.status === 'error' || presentation?.status === 'unavailable'
			? rgba(theme.colors.red[6], 0.8)
			: presentation?.status === 'running'
				? isDark
					? rgba(theme.colors.teal[4], 0.85)
					: rgba(theme.colors.teal[6], 0.8)
				: presentation?.status === 'pending'
					? rgba(theme.colors.yellow[6], 0.8)
					: 'color-mix(in srgb, var(--mantine-color-dimmed) 88%, transparent)'

	const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
		id: sortableId,
		disabled: dragDisabled,
		animateLayoutChanges: () => false,
	})

	const execution = status?.executionBadge
	const warning = status?.recentUpdateWarning
	const nameDescription = name
	const href = `/plugins/${pid}`

	return (
		<Box
			ref={setNodeRef}
			onClick={(e) => {
				const isModified = e.shiftKey || e.metaKey || e.ctrlKey
				if (isModified) {
					e.preventDefault()
					onSelect(e, pid, 'click')
					return
				}
				const target = e.target as HTMLElement | null
				if (target?.closest('[data-drag-handle]') || target?.closest('[data-quick-actions]')) return
				const link = (e.currentTarget as HTMLElement).querySelector(
					'[data-plugin-link]',
				) as HTMLElement | null
				link?.click?.()
			}}
			onContextMenu={(e) => {
				e.preventDefault()
				e.stopPropagation()
				onSelect(e, pid, 'context')
			}}
			data-plugin-row="true"
			style={{
				transform: transform ? `translate3d(${transform.x}px, ${transform.y}px, 0)` : undefined,
				transition: transition ?? 'opacity 120ms ease-out, background 120ms ease-out',
				opacity: isDragging ? 0.9 : 1,
				height: dh.rowH,
				padding: `${dh.py}px ${dh.px}px`,
				display: 'flex',
				alignItems: 'center',
				gap: rowGap,
				borderRadius: 'var(--mantine-radius-sm)',
				cursor: 'pointer',
				userSelect: 'none',
				background: rowBackground,
				color: rowColorValue,
				boxSizing: 'border-box',
			}}
			className="plx-pluginCatalog__row"
			data-po-row="1"
			data-plugin-id={pid}
			data-selected={selected || undefined}
			data-active={active || undefined}
			data-focused={focused || undefined}
			role="listitem"
			aria-roledescription="draggable plugin row"
		>
			<ActionIcon
				variant="subtle"
				size={handleSize}
				title={m['catalog.dragSort']({}, opts)}
				aria-label={m['catalog.dragSort']({}, opts)}
				data-drag-handle
				style={{
					flex: `0 0 ${handleSize}px`,
					touchAction: 'none',
					cursor: dragDisabled ? 'default' : isDragging ? 'grabbing' : 'grab',
				}}
				{...listeners}
				{...attributes}
				disabled={dragDisabled}
			>
				<IconGripVertical size={handleIconSize} />
			</ActionIcon>

			<Box style={{ flex: 1, minWidth: 0, display: 'flex', alignItems: 'center', gap: 6 }}>
				{LinkComp ? (
					<LinkComp
						to={href}
						data-plugin-link="true"
						style={{
							textDecoration: 'none',
							display: 'block',
							color: rowColorValue,
							minWidth: 0,
							flex: 1,
						}}
						onClick={(e: any) => {
							e.stopPropagation()
							if (e.shiftKey || e.metaKey || e.ctrlKey) {
								e.preventDefault()
								onSelect(e, pid, 'click')
							}
						}}
					>
						<CatalogTooltip
							label={nameDescription}
							multiline
							maw={440}
							events={{ hover: true, focus: true, touch: false }}
							withinPortal
							withArrow
						>
							<Text
								size={dh.font}
								style={{
									whiteSpace: 'nowrap',
									overflow: 'hidden',
									textOverflow: 'ellipsis',
									color: rowColorValue,
								}}
								aria-current={active ? 'page' : undefined}
							>
								{name}
							</Text>
						</CatalogTooltip>
					</LinkComp>
				) : (
					<CatalogTooltip
						label={nameDescription}
						multiline
						maw={440}
						events={{ hover: true, focus: true, touch: false }}
						withinPortal
						withArrow
					>
						<Anchor
							size={dh.font}
							href={href}
							underline="never"
							data-plugin-link="true"
							style={{
								flex: 1,
								minWidth: 0,
								whiteSpace: 'nowrap',
								overflow: 'hidden',
								textOverflow: 'ellipsis',
								color: rowColorValue,
							}}
							aria-current={active ? 'page' : undefined}
							onClick={(e) => {
								e.stopPropagation()
								if (e.shiftKey || e.metaKey || e.ctrlKey) {
									e.preventDefault()
									onSelect(e, pid, 'click')
								}
							}}
						>
							{name}
						</Anchor>
					</CatalogTooltip>
				)}
			</Box>

			{onQuickAction ? (
				<div className="plx-pluginCatalog__rowActions" data-quick-actions="true">
					{status?.availability === 'available' && (
						<CatalogTooltip
							label={
								running ? m['catalog.quickRestart']({}, opts) : m['catalog.quickStart']({}, opts)
							}
							withinPortal
							withArrow
						>
							<ActionIcon
								size={18}
								variant="subtle"
								color={running ? 'blue' : 'teal'}
								loading={quickBusy}
								disabled={quickBusy}
								aria-label={
									running ? m['catalog.quickRestart']({}, opts) : m['catalog.quickStart']({}, opts)
								}
								onClick={(event) => {
									event.preventDefault()
									event.stopPropagation()
									onQuickAction(pid, running ? 'restart' : 'start')
								}}
							>
								{running ? <IconRotateClockwise size={12} /> : <IconPlayerPlay size={12} />}
							</ActionIcon>
						</CatalogTooltip>
					)}
					{(running || status?.desiredState === 'running') && (
						<CatalogTooltip label={m['catalog.quickStop']({}, opts)} withinPortal withArrow>
							<ActionIcon
								size={18}
								variant="subtle"
								color="red"
								disabled={quickBusy}
								aria-label={m['catalog.quickStop']({}, opts)}
								onClick={(event) => {
									event.preventDefault()
									event.stopPropagation()
									onQuickAction(pid, 'stop')
								}}
							>
								<IconPlayerStop size={12} />
							</ActionIcon>
						</CatalogTooltip>
					)}
					<CatalogTooltip label={m['catalog.quickLogs']({}, opts)} withinPortal withArrow>
						<ActionIcon
							size={18}
							variant="subtle"
							color="gray"
							aria-label={m['catalog.quickLogs']({}, opts)}
							onClick={(event) => {
								event.preventDefault()
								event.stopPropagation()
								onQuickAction(pid, 'logs')
							}}
						>
							<IconTerminal2 size={12} />
						</ActionIcon>
					</CatalogTooltip>
				</div>
			) : null}

			{warning ? (
				<CatalogTooltip label={warning.description} withinPortal withArrow>
					<Text
						component="span"
						c={warning.tone}
						aria-label={warning.label}
						style={{ display: 'inline-flex', flexShrink: 0 }}
					>
						<IconAlertTriangle size={12} stroke={2.2} aria-hidden="true" />
					</Text>
				</CatalogTooltip>
			) : null}

			{execution ? (
				<CatalogTooltip
					label={execution.description}
					multiline
					maw={360}
					events={{ hover: true, focus: true, touch: false }}
					withinPortal
					withArrow
				>
					<Text
						component="span"
						c={execution.tone}
						className="plx-pluginCatalog__executionIndicator"
						aria-label={execution.label}
						role="img"
						tabIndex={0}
					>
						<span aria-hidden="true" />
					</Text>
				</CatalogTooltip>
			) : null}

			{presentation && (
				<CatalogTooltip
					label={
						presentation.attention?.message
							? `${presentation.label} · ${presentation.attention.message}`
							: presentation.label
					}
					withinPortal
					withArrow
					events={{ hover: true, focus: true, touch: false }}
				>
					<Box
						component="span"
						aria-label={presentation.label}
						role="img"
						tabIndex={0}
						className="plx-pluginCatalog__statusIndicator"
						style={{ color: statusColor }}
					>
						<span aria-hidden="true" />
					</Box>
				</CatalogTooltip>
			)}
		</Box>
	)
}

export const SortableRow = memo(SortableRowComponent)
