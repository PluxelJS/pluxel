import { m } from '#i18n'
import { ActionIcon, Tooltip } from '@mantine/core'
import type { PluginNodeAddress } from '@pluxel/core'
import { IconAdjustmentsHorizontal, IconPlugConnected } from '@tabler/icons-react'
import { buildPluginDetailHref } from '../../workbench/paths'
import { useOptionalAppLocale } from '../frames/AppLocaleProvider'
import { useWorkspaceSession } from './workspaceContext'

export function PluginConfigurationButton({
	owner,
	label,
	appearance = 'icon',
}: {
	owner: PluginNodeAddress
	label: string
	appearance?: 'icon' | 'tag'
}) {
	const locale = useOptionalAppLocale()
	const opts = { locale }
	const session = useWorkspaceSession()
	const ariaLabel = `${m['nav.openPluginConfig']({}, opts)} ${label}`
	const openConfig = () =>
		void session.workbench
			.open({ to: buildPluginDetailHref(owner) })
			.then((result) => session.check(result))
			.catch((error: unknown) => session.report(error))

	if (appearance === 'tag') {
		return (
			<Tooltip
				label={`${m['config.tabConfig']({}, opts)} · ${label}`}
				events={{ hover: true, focus: true, touch: false }}
			>
				<button
					type="button"
					className="plx-apps__pluginTag"
					aria-label={ariaLabel}
					onClick={openConfig}
				>
					<IconPlugConnected size={12} aria-hidden />
					<span>{label}</span>
				</button>
			</Tooltip>
		)
	}

	return (
		<Tooltip
			label={`${m['config.tabConfig']({}, opts)} · ${label}`}
			events={{ hover: true, focus: true, touch: false }}
		>
			<ActionIcon
				variant="subtle"
				color="gray"
				size="sm"
				aria-label={ariaLabel}
				onClick={openConfig}
			>
				<IconAdjustmentsHorizontal size={15} aria-hidden />
			</ActionIcon>
		</Tooltip>
	)
}
