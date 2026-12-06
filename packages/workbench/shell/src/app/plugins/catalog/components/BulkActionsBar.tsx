import { m } from '#i18n'
import { ActionIcon, Badge, Group, Paper } from '@mantine/core'
import { IconBan, IconPower, IconX } from '@tabler/icons-react'
import { useOptionalAppLocale } from '../../../frames/AppLocaleProvider'

export type BulkAction = 'auto-start-on' | 'auto-start-off' | 'clear'

type Props = {
	count: number
	busy: boolean
	canChangeAutoStart: boolean
	onAction: (action: BulkAction) => void
}

export function BulkActionsBar({ count, busy, canChangeAutoStart, onAction }: Props) {
	const locale = useOptionalAppLocale()
	const opts = { locale }
	return (
		<Paper className="plx-pluginCatalog__bulkBar" withBorder radius="sm" p={0} shadow="none">
			<Badge variant="light" color="gray" size="xs">
				{m['catalog.selectedCount']({ count }, opts)}
			</Badge>
			<Group gap={4} wrap="nowrap">
				<ActionIcon
					size="sm"
					variant="subtle"
					disabled={busy || !canChangeAutoStart}
					onClick={() => onAction('auto-start-off')}
					title={m['catalog.bulkAutoStartOffTitle']({}, opts)}
					aria-label={m['catalog.bulkAutoStartOff']({}, opts)}
				>
					<IconBan size={14} />
				</ActionIcon>
				<ActionIcon
					size="sm"
					variant="subtle"
					disabled={busy || !canChangeAutoStart}
					onClick={() => onAction('auto-start-on')}
					title={m['catalog.bulkAutoStartOnTitle']({}, opts)}
					aria-label={m['catalog.bulkAutoStartOn']({}, opts)}
				>
					<IconPower size={14} />
				</ActionIcon>
				<ActionIcon
					size="sm"
					variant="subtle"
					disabled={busy}
					onClick={() => onAction('clear')}
					title={m['catalog.clearSelection']({}, opts)}
					aria-label={m['catalog.clearSelection']({}, opts)}
				>
					<IconX size={14} />
				</ActionIcon>
			</Group>
		</Paper>
	)
}
