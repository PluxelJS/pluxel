import { m } from '#i18n/messages'
import { CloseButton, Group, SegmentedControl, TextInput } from '@mantine/core'
import { IconSearch } from '@tabler/icons-react'
import type { ReactNode } from 'react'
import { useOptionalAppLocale } from '../app/frames/AppLocaleProvider'

export interface TableFilterOption<T extends string = string> {
	value: T
	label: string
}

export interface TableFilterBarProps<T extends string = string> {
	filterValue?: T
	onFilterChange?: (value: T) => void
	filterOptions?: readonly TableFilterOption<T>[]
	filterAriaLabel?: string
	searchValue: string
	onSearchChange: (value: string) => void
	searchPlaceholder: string
	searchAriaLabel?: string
	searchWidth?: number | string
	extra?: ReactNode
}

/** Shared compact filter bar (SegmentedControl + clearable TextInput) used across list/table views. */
export function TableFilterBar<T extends string = string>({
	filterValue,
	onFilterChange,
	filterOptions,
	filterAriaLabel,
	searchValue,
	onSearchChange,
	searchPlaceholder,
	searchAriaLabel,
	searchWidth = 240,
	extra,
}: TableFilterBarProps<T>) {
	const locale = useOptionalAppLocale()
	const opts = { locale }
	return (
		<Group gap="xs" wrap="wrap" align="center">
			{filterOptions && filterValue !== undefined && onFilterChange ? (
				<SegmentedControl
					size="xs"
					aria-label={filterAriaLabel}
					value={filterValue}
					onChange={(value) => onFilterChange(value as T)}
					data={filterOptions.map((item) => ({ value: item.value, label: item.label }))}
				/>
			) : null}
			<TextInput
				size="xs"
				w={searchWidth}
				value={searchValue}
				onChange={(event) => onSearchChange(event.currentTarget.value)}
				placeholder={searchPlaceholder}
				aria-label={searchAriaLabel ?? searchPlaceholder}
				leftSection={<IconSearch size={13} />}
				rightSection={
					searchValue ? (
						<CloseButton
							size="xs"
							aria-label={m['common.clear']({}, opts)}
							onClick={() => onSearchChange('')}
						/>
					) : undefined
				}
			/>
			{extra}
		</Group>
	)
}
