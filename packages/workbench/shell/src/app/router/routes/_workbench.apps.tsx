import { m } from '#i18n/messages'
import { Group, Text, Title } from '@mantine/core'
import { formatPluginNodeRoute } from '@pluxel/core'
import { createFileRoute } from '@tanstack/react-router'
import { useWorkbenchState } from '@worksplit/react'
import { useMemo } from 'react'
import { resolveWorkbenchEntryLink } from '../../../workbench/entry-link'
import { useWorkbenchTargetSnapshot } from '../../../workbench/runtime'
import { useOptionalAppLocale } from '../../frames/AppLocaleProvider'
import { usePluginOverview } from '../../plugins/pluginOverview'
import { PinnedApplications } from '../../workbench/PinnedApplications'
import { WorkspaceNavigation } from '../../workbench/WorkspaceNavigation'
import { useWorkspaceSession } from '../../workbench/workspaceContext'

function AppsRoute() {
	const locale = useOptionalAppLocale()
	const label = m['apps.allApplications']({}, { locale })
	const session = useWorkspaceSession()
	const shortcuts = useWorkbenchState(session.workbench, () => session.sidebarShortcuts())
	const snapshot = useWorkbenchTargetSnapshot(null)
	const { overview } = usePluginOverview()

	const stats = useMemo(() => {
		const published = (snapshot.layout?.entries ?? []).filter(
			(e) =>
				e.placement.kind === 'tab' ||
				(e.placement.kind === 'route' && Boolean(e.placement.navigation)),
		)
		const statusByRoute = new Map(
			(overview?.status.statuses ?? []).map((entry) => [entry.route, entry]),
		)
		let running = 0
		let apps = 0
		let tabs = 0
		for (const entry of published) {
			if (entry.placement.kind === 'route') apps++
			else tabs++
			const status = statusByRoute.get(formatPluginNodeRoute(entry.target.node))
			if (status?.lifecycleState === 'running') running++
		}
		let stalePins = 0
		for (const shortcut of shortcuts) {
			if (resolveWorkbenchEntryLink(shortcut, snapshot).unavailable) stalePins++
		}
		return { total: published.length, apps, tabs, running, pinned: shortcuts.length, stalePins }
	}, [overview?.status.statuses, shortcuts, snapshot])

	return (
		<div className="plx-apps">
			<div className="plx-apps__header">
				<Group justify="space-between" align="center" wrap="wrap" gap="xs">
					<div>
						<Title order={1} size="h3">
							{m['apps.applications']({}, { locale })}
						</Title>
						<Text size="xs" c="dimmed">
							{m['apps.launchPluginBusinessPagesManage']({}, { locale })}
						</Text>
					</div>
					<Group gap="xs" wrap="wrap" style={{ fontVariantNumeric: 'tabular-nums' }}>
						<Text size="xs" c="dimmed">
							{stats.tabs > 0 && stats.apps > 0
								? m['apps.summaryWithTabs'](
										{ apps: stats.apps, tabs: stats.tabs, pinned: stats.pinned },
										{ locale },
									)
								: m['apps.appsReadyPinned'](
										{ total: stats.total, running: stats.running, pinned: stats.pinned },
										{ locale },
									)}
						</Text>
						{stats.stalePins > 0 && (
							<Text size="xs" fw={600} c="orange">
								· {m['apps.stale']({ stalePins: stats.stalePins }, { locale })}
							</Text>
						)}
					</Group>
				</Group>
			</div>
			<div className="plx-apps__columns">
				<PinnedApplications />
				<section className="plx-apps__catalog" aria-label={label}>
					<Title order={2} size="h4">
						{label}
					</Title>
					<WorkspaceNavigation mode="publications" defaultFilter="apps" />
				</section>
			</div>
		</div>
	)
}

export const Route = createFileRoute('/_workbench/apps')({
	staticData: { worksplit: { title: '应用' } },
	component: AppsRoute,
})
