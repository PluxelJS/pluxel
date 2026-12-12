import { m } from '#i18n/messages'
import { ActionIcon, Group, Stack, TextInput } from '@mantine/core'
import {
	IconAlertTriangle,
	IconBellExclamation,
	IconFilterOff,
	IconPlayerPlay,
	IconPlayerStop,
	IconSearch,
	IconX,
} from '@tabler/icons-react'
import type React from 'react'
import { useOptionalAppLocale } from '../../../frames/AppLocaleProvider'
import type { StatusCounts } from '../catalogOverview'
import type { StatusFilterState } from '../filterModel'

type Props = {
	value: string
	onChange: (value: string) => void
	inputRef: React.RefObject<HTMLInputElement | null>
	statusFilter: StatusFilterState
	statusCounts: StatusCounts
	attentionCount?: number
	onToggleStatus: (key: keyof StatusFilterState) => void
	onResetStatusFilter: () => void
	hasActiveStatusFilter: boolean
}

export function SearchBar({
	value,
	onChange,
	inputRef,
	statusFilter,
	statusCounts,
	attentionCount = 0,
	onToggleStatus,
	onResetStatusFilter,
	hasActiveStatusFilter,
}: Props) {
	const locale = useOptionalAppLocale()
	const opts = { locale }
	const attentionActive = Boolean(statusFilter.attentionOnly)

	const clearBtn = value ? (
		<ActionIcon
			size="xs"
			variant="subtle"
			onClick={() => onChange('')}
			title={m['catalog.clearSearch']({}, opts)}
			aria-label={m['catalog.clearSearch']({}, opts)}
		>
			<IconX size={13} />
		</ActionIcon>
	) : undefined

	const runningAria = m['catalog.runningAria']({ count: statusCounts.running }, opts)
	const stoppedAria = m['catalog.stoppedAria']({ count: statusCounts.stopped }, opts)
	const unavailableAria = m['catalog.unavailableAria']({ count: statusCounts.unavailable }, opts)

	return (
		<Stack gap={5}>
			<TextInput
				ref={inputRef}
				placeholder={m['catalog.searchPlaceholder']({}, opts)}
				value={value}
				onChange={(e) => onChange(e.currentTarget.value)}
				leftSection={<IconSearch size={14} />}
				leftSectionPointerEvents="none"
				rightSection={clearBtn}
				rightSectionPointerEvents="auto"
				size="xs"
				variant="default"
				radius="sm"
				aria-label={m['catalog.searchAriaLabel']({}, opts)}
			/>
			<div
				className="plx-pluginCatalog__statusStrip"
				role="group"
				aria-label={m['catalog.statusFilterBarAria']({}, opts)}
			>
				<button
					type="button"
					className="plx-pluginCatalog__statusPill"
					data-tone="running"
					data-active={statusFilter.running || undefined}
					data-empty={statusCounts.running === 0 || undefined}
					onClick={() => onToggleStatus('running')}
					title={m['catalog.statusRunningHint']({ count: statusCounts.running }, opts)}
					aria-label={runningAria}
					aria-pressed={statusFilter.running}
				>
					<IconPlayerPlay size={11} aria-hidden />
					<span>{m['catalog.statusRunningCount']({ count: statusCounts.running }, opts)}</span>
				</button>
				<button
					type="button"
					className="plx-pluginCatalog__statusPill"
					data-tone="stopped"
					data-active={statusFilter.stopped || undefined}
					data-empty={statusCounts.stopped === 0 || undefined}
					onClick={() => onToggleStatus('stopped')}
					title={m['catalog.statusStoppedHint']({ count: statusCounts.stopped }, opts)}
					aria-label={stoppedAria}
					aria-pressed={statusFilter.stopped}
				>
					<IconPlayerStop size={11} aria-hidden />
					<span>{m['catalog.statusStoppedCount']({ count: statusCounts.stopped }, opts)}</span>
				</button>
				<button
					type="button"
					className="plx-pluginCatalog__statusPill"
					data-tone="unavailable"
					data-active={statusFilter.unavailable || undefined}
					data-empty={statusCounts.unavailable === 0 || undefined}
					onClick={() => onToggleStatus('unavailable')}
					title={m['catalog.statusUnavailableHint']({ count: statusCounts.unavailable }, opts)}
					aria-label={unavailableAria}
					aria-pressed={statusFilter.unavailable}
				>
					<IconAlertTriangle size={11} aria-hidden />
					<span>
						{m['catalog.statusUnavailableCount']({ count: statusCounts.unavailable }, opts)}
					</span>
				</button>
				{(attentionCount > 0 || attentionActive) && (
					<button
						type="button"
						className="plx-pluginCatalog__statusPill"
						data-tone="attention"
						data-active={attentionActive || undefined}
						data-has-items={attentionCount > 0 || undefined}
						onClick={() => onToggleStatus('attentionOnly')}
						title={m['catalog.statusAttentionHint']({ count: attentionCount }, opts)}
						aria-label={m['catalog.statusAttentionHint']({ count: attentionCount }, opts)}
						aria-pressed={attentionActive}
					>
						<IconBellExclamation size={11} aria-hidden />
						<span>{m['catalog.statusAttentionCount']({ count: attentionCount }, opts)}</span>
					</button>
				)}
				{hasActiveStatusFilter ? (
					<Group gap={0} ml="auto">
						<ActionIcon
							size="xs"
							variant="subtle"
							onClick={onResetStatusFilter}
							title={m['catalog.resetStatusFilter']({}, opts)}
							aria-label={m['catalog.resetStatusFilter']({}, opts)}
						>
							<IconFilterOff size={12} />
						</ActionIcon>
					</Group>
				) : null}
			</div>
		</Stack>
	)
}
