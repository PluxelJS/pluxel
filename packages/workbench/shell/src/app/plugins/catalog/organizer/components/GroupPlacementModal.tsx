import { m } from '#i18n/messages'
import { Button, Group, Modal, Select, Stack, Text } from '@mantine/core'
import { useEffect, useState } from 'react'
import { useOptionalAppLocale } from '../../../../frames/AppLocaleProvider'

type GroupPlacementOption = {
	value: string
	label: string
}

type GroupPlacementModalProps = {
	opened: boolean
	count: number
	options: GroupPlacementOption[]
	initialValue?: string
	onClose: () => void
	onSubmit: (targetGroupId: string) => void
}

export function GroupPlacementModal({
	opened,
	count,
	options,
	initialValue,
	onClose,
	onSubmit,
}: GroupPlacementModalProps) {
	const locale = useOptionalAppLocale()
	const opts = { locale }
	const [value, setValue] = useState<string | null>(initialValue ?? options[0]?.value ?? null)

	useEffect(() => {
		if (!opened) return
		setValue(initialValue ?? options[0]?.value ?? null)
	}, [initialValue, opened, options])

	return (
		<Modal
			opened={opened}
			onClose={onClose}
			title={m['catalog.groupPlacementTitle']({}, opts)}
			centered
			size="sm"
		>
			<form
				onSubmit={(event) => {
					event.preventDefault()
					if (!value) return
					onSubmit(value)
				}}
			>
				<Stack gap="sm">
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
						<Button type="submit" disabled={!value}>
							{m['catalog.move']({}, { locale })}
						</Button>
					</Group>
				</Stack>
			</form>
		</Modal>
	)
}
