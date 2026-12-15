import { m } from '#i18n/messages'
import { Button, Group, Modal, Select, Stack, Text } from '@mantine/core'
import { useState, type ReactNode } from 'react'
import { useOptionalAppLocale } from '../../../../frames/AppLocaleProvider'
import type { GroupConfig } from '../types'

type GroupPlacementModalProps = {
	count: number
	groups: GroupConfig[]
	disabled: boolean
	notice: ReactNode
	onClose: () => void
	onSubmit: (targetGroupId: string) => void
}

export function GroupPlacementModal({
	count,
	groups,
	disabled,
	notice,
	onClose,
	onSubmit,
}: GroupPlacementModalProps) {
	const locale = useOptionalAppLocale()
	const opts = { locale }
	const [value, setValue] = useState<string | null>('ROOT_UNGROUPED')
	const options = [
		{ value: 'ROOT_UNGROUPED', label: m['catalog.ungrouped']({}, opts) },
		...groups.map((group) => ({
			value: group.groupId,
			label: group.name || m['catalog.unnamedGroup']({}, opts),
		})),
	]

	return (
		<Modal
			opened
			onClose={onClose}
			title={m['catalog.groupPlacementTitle']({}, opts)}
			centered
			size="sm"
		>
			<form
				onSubmit={(event) => {
					event.preventDefault()
					if (disabled || !value) return
					onSubmit(value)
				}}
			>
				<Stack gap="sm">
					{notice}
					<Text size="sm" c="dimmed">
						{m['catalog.moveSelectedPluginsToThe']({ count }, { locale })}
					</Text>
					<Select
						autoFocus
						label={m['catalog.targetGroup']({}, { locale })}
						data={options}
						value={value}
						onChange={setValue}
						allowDeselect={false}
					/>
					<Group justify="flex-end" gap="xs">
						<Button variant="default" onClick={onClose}>
							{m['actions.cancel']({}, opts)}
						</Button>
						<Button type="submit" disabled={disabled || !value}>
							{m['catalog.move']({}, { locale })}
						</Button>
					</Group>
				</Stack>
			</form>
		</Modal>
	)
}
