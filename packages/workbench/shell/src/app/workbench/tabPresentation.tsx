import { type Locale } from '#i18n'
import { m } from '#i18n/messages'
import {
	IconApps,
	IconFile,
	IconHistory,
	IconHome2,
	IconInfoCircle,
	IconLayoutSidebarLeftExpand,
	IconPuzzle,
	IconShieldLock,
	IconTerminal2,
	IconTopologyStar3,
	IconWorld,
} from '@tabler/icons-react'
import type { ReactNode } from 'react'
import { OUTBOUND_HTTP_PATH } from '../outbound-http/paths'

export interface DocumentTabPresentation {
	icon: ReactNode
	title: string
}

function stripBasepath(pathname: string, basepath: string): string {
	if (!basepath || basepath === '/') return pathname || '/'
	const normalizedBase = basepath.endsWith('/') ? basepath.slice(0, -1) : basepath
	if (pathname === normalizedBase) return '/'
	if (pathname.startsWith(`${normalizedBase}/`)) return pathname.slice(normalizedBase.length)
	return pathname || '/'
}

/**
 * Resolves semantic icons and live locale-aware titles for built-in workbench tabs.
 * Dynamic document titles (such as specific plugin names or plugin-scoped logs) stay intact.
 */
export function resolveDocumentTabPresentation(
	nodeId: string,
	href: string | undefined,
	fallbackTitle: string,
	basepath: string,
	locale: Locale,
): DocumentTabPresentation {
	if (nodeId === 'navigation') {
		return {
			icon: <IconLayoutSidebarLeftExpand size={14} />,
			title: m['nav.pages.plugins']({}, { locale }),
		}
	}
	if (nodeId === 'plugin-inspector') {
		return {
			icon: <IconInfoCircle size={14} />,
			title: m['nav.inspector']({}, { locale }),
		}
	}
	if (nodeId === 'console-logs') {
		return {
			icon: <IconTerminal2 size={14} />,
			title: m['nav.consoleLogs']({}, { locale }),
		}
	}
	if (!href) {
		return { icon: <IconFile size={14} />, title: fallbackTitle }
	}

	let pathname = ''
	let searchParams: URLSearchParams | null = null
	try {
		const url = new URL(href, 'http://workbench.local')
		pathname = stripBasepath(url.pathname, basepath)
		searchParams = url.searchParams
	} catch {
		return { icon: <IconFile size={14} />, title: fallbackTitle }
	}

	const opts = { locale }
	if (pathname === '/' || pathname === '') {
		return { icon: <IconHome2 size={14} />, title: m['nav.pages.home']({}, opts) }
	}
	if (pathname === '/apps') {
		return { icon: <IconApps size={14} />, title: m['nav.pages.apps']({}, opts) }
	}
	if (pathname === '/plugins' || pathname === '/plugins/') {
		return { icon: <IconPuzzle size={14} />, title: m['nav.pages.plugins']({}, opts) }
	}
	if (pathname.startsWith('/plugins/')) {
		return { icon: <IconPuzzle size={14} />, title: fallbackTitle }
	}
	if (pathname === '/logs') {
		const hasPlugin = Boolean(searchParams?.get('plugin'))
		return {
			icon: <IconTerminal2 size={14} />,
			title: hasPlugin ? fallbackTitle : m['nav.pages.logs']({}, opts),
		}
	}
	if (pathname === '/plugin-graph') {
		return { icon: <IconTopologyStar3 size={14} />, title: m['nav.pages.pluginGraph']({}, opts) }
	}
	if (pathname === OUTBOUND_HTTP_PATH) {
		return { icon: <IconWorld size={14} />, title: m['nav.pages.outboundHttp']({}, opts) }
	}
	if (pathname === '/security') {
		return { icon: <IconShieldLock size={14} />, title: m['nav.pages.security']({}, opts) }
	}
	if (pathname === '/security/audit') {
		return { icon: <IconHistory size={14} />, title: m['nav.pages.securityAudit']({}, opts) }
	}
	return { icon: <IconFile size={14} />, title: fallbackTitle }
}
