import { m } from '#i18n/messages'
import { ActionIcon, Tooltip } from '@mantine/core'
import type { PluginNodeAddress } from '@pluxel/core'
import { IconAdjustmentsHorizontal } from '@tabler/icons-react'
import { buildPluginDetailHref } from '../../workbench/paths'
import { useOptionalAppLocale } from '../frames/AppLocaleProvider'
import { useWorkspaceSession } from './workspaceContext'

export function PluginConfigurationButton({
	owner,
	label,
}: {
	owner: PluginNodeAddress
	label: string
}) {
	const locale = useOptionalAppLocale()
	const opts = { locale }
	const session = useWorkspaceSession()
	const ariaLabel = `${m['nav.openPluginConfig']({}, opts)} ${label}`
	const openConfig = () =>
		void session.workbench
			.open({ to: buildPluginDetailHref(owner, '/config') })
			.then((result) => session.check(result))
			.catch((error: unknown) => session.report(error))

	return (
		<Tooltip
			label={`${m['config.tabConfig']({}, opts)} · ${label}`}
			events={{ hover: true, focus: true, touch: false }}
		>
			<ActionIcon
				className="plx-apps__pluginConfigBtn"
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
