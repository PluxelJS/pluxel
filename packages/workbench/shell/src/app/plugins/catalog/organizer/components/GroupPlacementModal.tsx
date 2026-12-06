import { m } from '#i18n'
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
	const isEn = locale === 'en'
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
						{isEn
							? `Move ${count} selected plugins to the target group. Selection is preserved for further bulk actions.`
							: `将当前选中的 ${count} 个插件移动到目标分组。移动后会保持选中状态，便于继续批量操作。`}
					</Text>
					<Select
						autoFocus
						label={isEn ? 'Target group' : '目标分组'}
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
							{isEn ? 'Move' : '移动'}
						</Button>
					</Group>
				</Stack>
			</form>
		</Modal>
	)
}
