import { m } from '#i18n'
import { ActionIcon, Tooltip } from '@mantine/core'
import { IconPin, IconPinnedOff } from '@tabler/icons-react'
import { useOptionalAppLocale } from '../frames/AppLocaleProvider'

export function SidebarPinButton({
	label,
	pinned,
	onToggle,
}: {
	label: string
	pinned?: boolean
	onToggle(): void
}) {
	const locale = useOptionalAppLocale()
	const opts = { locale }
	const action = pinned
		? locale === 'en'
			? m['nav.unpinFromSidebar']({}, opts)
			: '取消侧栏固定'
		: m['nav.pinToSidebar']({}, opts)
	return (
		<Tooltip label={action} events={{ hover: true, focus: true, touch: false }}>
			<ActionIcon
				variant={pinned ? 'light' : 'subtle'}
				size="sm"
				aria-label={`${action} ${label}`}
				aria-pressed={pinned}
				onClick={onToggle}
			>
				{pinned ? <IconPinnedOff size={14} aria-hidden /> : <IconPin size={14} aria-hidden />}
			</ActionIcon>
		</Tooltip>
	)
}
