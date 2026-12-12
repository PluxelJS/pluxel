import { m } from '#i18n/messages'
import { Badge, Button, Group, Paper } from '@mantine/core'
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
				<Button
					size="compact-xs"
					variant="light"
					color="teal"
					disabled={busy || !canChangeAutoStart}
					onClick={() => onAction('auto-start-on')}
					title={m['catalog.bulkAutoStartOnTitle']({}, opts)}
					aria-label={m['catalog.bulkAutoStartOn']({}, opts)}
				>
					{m['catalog.bulkAutoStartOn']({}, opts)}
				</Button>
				<Button
					size="compact-xs"
					variant="subtle"
					color="gray"
					disabled={busy || !canChangeAutoStart}
					onClick={() => onAction('auto-start-off')}
					title={m['catalog.bulkAutoStartOffTitle']({}, opts)}
					aria-label={m['catalog.bulkAutoStartOff']({}, opts)}
				>
					{m['catalog.bulkAutoStartOff']({}, opts)}
				</Button>
				<Button
					size="compact-xs"
					variant="subtle"
					color="gray"
					disabled={busy}
					onClick={() => onAction('clear')}
					title={m['catalog.clearSelection']({}, opts)}
					aria-label={m['catalog.clearSelection']({}, opts)}
				>
					{m['actions.cancel']({}, opts)}
				</Button>
			</Group>
		</Paper>
	)
}
