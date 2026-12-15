import { ActionIcon, Tooltip, type ActionIconProps } from '@mantine/core'
import { IconRefresh } from '@tabler/icons-react'

export function RefreshAction({
	label,
	loading,
	onClick,
	size,
	variant = 'default',
	iconSize = 16,
}: {
	label: string
	loading: boolean
	onClick: () => void
	size?: ActionIconProps['size']
	variant?: ActionIconProps['variant']
	iconSize?: number
}) {
	return (
		<Tooltip label={label}>
			<ActionIcon
				type="button"
				size={size}
				variant={variant}
				aria-label={label}
				loading={loading}
				onClick={onClick}
			>
				<IconRefresh size={iconSize} aria-hidden />
			</ActionIcon>
		</Tooltip>
	)
}
