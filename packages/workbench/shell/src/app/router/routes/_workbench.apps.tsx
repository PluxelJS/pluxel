import { Badge, Group, Text, Title } from '@mantine/core'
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
	const isEn = locale === 'en'
	const label = isEn ? 'All Applications' : '全部应用'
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
		for (const entry of published) {
			const status = statusByRoute.get(formatPluginNodeRoute(entry.target.node))
			if (status?.lifecycleState === 'running') running++
		}
		let stalePins = 0
		for (const shortcut of shortcuts) {
			if (resolveWorkbenchEntryLink(shortcut, snapshot).unavailable) stalePins++
		}
		return { total: published.length, running, pinned: shortcuts.length, stalePins }
	}, [overview?.status.statuses, shortcuts, snapshot])

	return (
		<div className="plx-apps">
			<div className="plx-apps__header">
				<Group justify="space-between" align="center" wrap="wrap" gap="xs">
					<div>
						<Title order={1} size="h3">
							{isEn ? 'Applications' : '应用管理'}
						</Title>
						<Text size="xs" c="dimmed">
							{isEn
								? 'Launch plugin business pages, manage sidebar pins, or open apps side by side.'
								: '启动插件发布的业务页面、管理侧栏固定入口，或在新标签页并排打开多个应用。'}
						</Text>
					</div>
					<Group gap="xs">
						<Badge variant="light" color="gray" size="sm">
							{isEn ? `${stats.total} apps` : `共 ${stats.total} 个应用`}
						</Badge>
						{stats.total > 0 && (
							<Badge variant="light" color="teal" size="sm">
								{isEn ? `${stats.running} ready` : `可用 ${stats.running}`}
							</Badge>
						)}
						<Badge variant="light" color="blue" size="sm">
							{isEn ? `${stats.pinned} pinned` : `已固定 ${stats.pinned}`}
						</Badge>
						{stats.stalePins > 0 && (
							<Badge variant="light" color="orange" size="sm">
								{isEn ? `${stats.stalePins} stale` : `失效固定 ${stats.stalePins}`}
							</Badge>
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
					<WorkspaceNavigation mode="publications" />
				</section>
			</div>
		</div>
	)
}

export const Route = createFileRoute('/_workbench/apps')({
	staticData: { worksplit: { title: '应用' } },
	component: AppsRoute,
})
