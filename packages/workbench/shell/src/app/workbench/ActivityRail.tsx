import { m } from '#i18n/messages'
import {
	IconLayoutSidebarLeftCollapse,
	IconLayoutSidebarLeftExpand,
	IconPlugConnectedX,
} from '@tabler/icons-react'
import { Tooltip } from '@mantine/core'
import { useWorkbenchState } from '@worksplit/react'
import { Fragment, useMemo, useSyncExternalStore } from 'react'
import { useOptionalRuntimeManagementClient } from '../../runtime'
import { useOptionalAppLocale } from '../frames/AppLocaleProvider'
import { usePluginOverview } from '../plugins/pluginOverview'
import { isBlockingAttention, pluginAttention } from '../plugins/pluginOverviewModel'
import { getAppsPage, getBuiltinPages } from './navigationItems'
import { useWorkspaceSession } from './workspaceContext'
import { useWorkbenchTargetSnapshot } from '../../workbench/runtime'
import { resolveWorkbenchEntryLink, sidebarShortcutId } from '../../workbench/entry-link'
import { WorkbenchEntryIcon } from './WorkbenchEntryIcon'
import { RouterLinkAdapter } from '../router/RouterLinkAdapter'

function OptionalPluginsAttentionBadge({ expanded }: { expanded: boolean }) {
	const client = useOptionalRuntimeManagementClient()
	if (!client) return null
	return <PluginsAttentionBadge expanded={expanded} />
}

function PluginsAttentionBadge({ expanded }: { expanded: boolean }) {
	const locale = useOptionalAppLocale()
	const opts = { locale }
	const overview = usePluginOverview()
	const attentionCount = useMemo(() => {
		const statuses = overview.overview?.plugins ?? []
		let count = 0
		for (const plugin of statuses) {
			if (isBlockingAttention(pluginAttention(plugin, locale))) count++
		}
		return count
	}, [locale, overview.overview?.plugins])
	if (attentionCount <= 0) return null
	const ariaLabel = m['nav.attentionBadge']({ count: attentionCount }, opts)
	if (expanded) {
		return (
			<span className="plx-activity__badgeInline" aria-label={ariaLabel} title={ariaLabel}>
				{attentionCount > 99 ? '99+' : attentionCount}
			</span>
		)
	}
	return (
		<span className="plx-activity__badgeDot" aria-label={ariaLabel} title={ariaLabel}>
			{attentionCount > 9 ? '9+' : attentionCount}
		</span>
	)
}

export function ActivityRail({ onShowPlugins }: { onShowPlugins: () => void }) {
	const locale = useOptionalAppLocale()
	const opts = { locale }
	const session = useWorkspaceSession()
	const snapshot = useWorkbenchTargetSnapshot(null)
	const mode = useWorkbenchState(session.workbench, () => session.navigationMode())
	const active = useWorkbenchState(session.workbench, () => session.workbench.getActiveDocument())
	useSyncExternalStore(session.subscribeContentState, session.getContentRevision)
	const workspace = session.activeWorkspace()
	const pathname = active ? new URL(active.href, location.origin).pathname : ''
	const base = session.basepath === '/' ? '' : session.basepath
	const expanded = mode === 'labels'
	const navigationOpen = useWorkbenchState(session.workbench, () =>
		session.isToolVisible('navigation'),
	)
	useWorkbenchState(session.workbench, (state) => state.revision)

	const railPages = useMemo(() => {
		const pages = getBuiltinPages(locale)
		const apps = getAppsPage(locale)
		return [
			...pages.filter((page) => page.href !== '/apps' && page.href !== '/security/audit'),
			apps,
		]
	}, [locale])

	const shortcuts = session.sidebarShortcuts().map((shortcut) => ({
		shortcut,
		resolved: resolveWorkbenchEntryLink(shortcut, snapshot),
	}))
	const shortcutActive = shortcuts.some(
		({ resolved }) => resolved.href !== undefined && active?.href === `${base}${resolved.href}`,
	)
	return (
		<nav className="plx-activity" data-mode={mode} aria-label={m['nav.railAriaLabel']({}, opts)}>
			<div className="plx-activity__items">
				{railPages.map(({ href, label, icon: Icon }) => {
					const path = `${base}${href}`
					const current =
						href === '/plugins'
							? workspace === 'plugins' || pathname === `${base}/plugins`
							: href === '/apps'
								? (workspace === 'apps' && !shortcutActive) || pathname === `${base}/apps`
								: pathname === path ||
									(href === '/' ? pathname === base : pathname.startsWith(`${path}/`))
					const isPlugins = href === '/plugins'
					const props = {
						className: 'plx-activity__item',
						'aria-label': label,
						'aria-current': isPlugins ? undefined : current ? ('page' as const) : undefined,
						'aria-pressed': isPlugins ? navigationOpen : undefined,
						'data-panel-open': isPlugins && navigationOpen ? 'true' : undefined,
						'data-workspace-active': isPlugins && current ? 'true' : undefined,
					}
					const content = (
						<>
							<span className="plx-activity__iconWrap">
								<Icon size={20} stroke={1.7} aria-hidden />
								{isPlugins && !expanded && <OptionalPluginsAttentionBadge expanded={false} />}
							</span>
							{expanded && (
								<span className="plx-activity__labelWrap">
									<span>{label}</span>
									{isPlugins && <OptionalPluginsAttentionBadge expanded />}
								</span>
							)}
						</>
					)
					return (
						<Fragment key={href}>
							{href === '/apps' && (
								<div
									className="plx-activity__divider"
									role="separator"
									aria-label={m['nav.appsDivider']({}, opts)}
								/>
							)}
							<Tooltip
								label={label}
								position="right"
								openDelay={400}
								closeDelay={0}
								disabled={expanded}
							>
								{isPlugins ? (
									<button
										type="button"
										{...props}
										onClick={(event) => {
											event.currentTarget.blur()
											onShowPlugins()
										}}
									>
										{content}
									</button>
								) : (
									<RouterLinkAdapter
										to={href}
										{...props}
										onClick={(event) => {
											event.currentTarget.blur()
										}}
									>
										{content}
									</RouterLinkAdapter>
								)}
							</Tooltip>
						</Fragment>
					)
				})}
				{shortcuts.map(({ shortcut, resolved }) => {
					const href = resolved.href
					const current = href !== undefined && active?.href === `${base}${href}`
					const unavailable = Boolean(resolved.unavailable)
					const props = {
						className: 'plx-activity__item',
						'aria-label': resolved.label,
						'aria-current': current ? ('page' as const) : undefined,
						'data-unavailable': unavailable || undefined,
					}
					const disambiguatedLabel =
						resolved.kind === 'tab' && resolved.ownerName && resolved.ownerName !== resolved.label
							? `${resolved.label} · ${resolved.ownerName}`
							: resolved.label
					const content = (
						<>
							<span className="plx-activity__iconWrap">
								{unavailable && !resolved.icon ? (
									<IconPlugConnectedX size={20} stroke={1.7} aria-hidden />
								) : (
									<WorkbenchEntryIcon icon={resolved.icon} icons={snapshot.layout?.icons} />
								)}
								{unavailable && <span className="plx-activity__unavailableDot" aria-hidden />}
							</span>
							{expanded && <span>{disambiguatedLabel}</span>}
						</>
					)
					return (
						<Tooltip
							key={sidebarShortcutId(shortcut)}
							label={
								resolved.unavailable
									? `${disambiguatedLabel} · ${resolved.unavailable}`
									: disambiguatedLabel
							}
							position="right"
							openDelay={400}
							closeDelay={0}
							disabled={expanded && !resolved.unavailable}
						>
							{href ? (
								<RouterLinkAdapter
									to={href}
									{...props}
									onClick={(event) => {
										event.currentTarget.blur()
									}}
								>
									{content}
								</RouterLinkAdapter>
							) : (
								<button type="button" {...props} aria-disabled="true">
									{content}
								</button>
							)}
						</Tooltip>
					)
				})}
			</div>
			<Tooltip
				label={m['nav.showIconsAndLabels']({}, opts)}
				position="right"
				openDelay={400}
				closeDelay={0}
				disabled={expanded}
			>
				<button
					type="button"
					className="plx-activity__item plx-activity__mode"
					aria-label={
						expanded ? m['nav.iconsOnly']({}, opts) : m['nav.showIconsAndLabels']({}, opts)
					}
					aria-pressed={expanded}
					onClick={() => {
						void session
							.setNavigationMode(expanded ? 'icons' : 'labels')
							.catch((error: unknown) => session.report(error))
					}}
				>
					{expanded ? (
						<>
							<IconLayoutSidebarLeftCollapse size={18} stroke={1.7} aria-hidden />
							<span>{m['nav.iconsOnly']({}, opts)}</span>
						</>
					) : (
						<IconLayoutSidebarLeftExpand size={18} stroke={1.7} aria-hidden />
					)}
				</button>
			</Tooltip>
		</nav>
	)
}
