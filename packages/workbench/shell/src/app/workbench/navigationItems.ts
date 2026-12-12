import { baseLocale, type Locale } from '#i18n'
import { m } from '#i18n/messages'
import {
	IconHome2,
	IconApps,
	IconPuzzle,
	IconTerminal2,
	IconShieldLock,
	IconHistory,
	IconWorld,
	IconTopologyStar3,
} from '@tabler/icons-react'
import { OUTBOUND_HTTP_PATH } from '../outbound-http/paths'

export function getAppsPage(locale: Locale = baseLocale) {
	const opts = { locale }
	return {
		href: '/apps' as const,
		label: m['nav.pages.apps']({}, opts),
		description: m['nav.pages.appsDesc']({}, opts),
		icon: IconApps,
	}
}

export function getBuiltinPages(locale: Locale = baseLocale) {
	const opts = { locale }
	const apps = getAppsPage(locale)
	return [
		{
			href: '/' as const,
			label: m['nav.pages.home']({}, opts),
			description: m['nav.pages.homeDesc']({}, opts),
			icon: IconHome2,
		},
		apps,
		{
			href: '/plugins' as const,
			label: m['nav.pages.plugins']({}, opts),
			description: m['nav.pages.pluginsDesc']({}, opts),
			icon: IconPuzzle,
		},
		{
			href: '/logs' as const,
			label: m['nav.pages.logs']({}, opts),
			description: m['nav.pages.logsDesc']({}, opts),
			icon: IconTerminal2,
		},
		{
			href: OUTBOUND_HTTP_PATH,
			label: m['nav.pages.outboundHttp']({}, opts),
			description: m['nav.pages.outboundHttpDesc']({}, opts),
			icon: IconWorld,
		},
		{
			href: '/security' as const,
			label: m['nav.pages.security']({}, opts),
			description: m['nav.pages.securityDesc']({}, opts),
			icon: IconShieldLock,
		},
		{
			href: '/security/audit' as const,
			label: m['nav.pages.securityAudit']({}, opts),
			description: m['nav.pages.securityAuditDesc']({}, opts),
			icon: IconHistory,
		},
		{
			href: '/plugin-graph' as const,
			label: m['nav.pages.pluginGraph']({}, opts),
			description: m['nav.pages.pluginGraphDesc']({}, opts),
			icon: IconTopologyStar3,
		},
	] as const
}

export const appsPage = getAppsPage(baseLocale)

/** Built-in destinations; user-selected publication shortcuts share the rail separately. */
export const builtinPages = getBuiltinPages(baseLocale)
