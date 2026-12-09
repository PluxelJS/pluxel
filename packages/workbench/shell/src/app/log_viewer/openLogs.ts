import { type Locale } from '#i18n'
import { m } from '#i18n/messages'
import {
	formatPluginNodeReference,
	formatPluginNodeRoute,
	type PluginNodeAddress,
} from '@pluxel/core'
import { buildLogsHref } from '../router/logsSearch'
import type { WorkbenchNavigationContextValue } from '../workbench/context'
import type { WorkspaceSession } from '../workbench/session'

export interface OpenLogsTabOptions {
	plugin?: PluginNodeAddress
	pluginLabel?: string
	problemsOnly?: boolean
	query?: string
	locale?: Locale
}

/**
 * Unified log navigation contract:
 * - Full / all / cross-plugin logs always prefer opening a dedicated `/logs` workspace tab.
 * - Live single-plugin inspection while inside a plugin uses the bottom console drawer.
 */
export function openLogsTab(
	navigation: WorkbenchNavigationContextValue,
	options: OpenLogsTabOptions = {},
): void {
	const { plugin, pluginLabel, problemsOnly = false, query, locale } = options
	const opts = locale ? { locale } : {}
	const path = buildLogsHref({
		plugin: plugin ? formatPluginNodeReference(plugin) : undefined,
		level: problemsOnly ? 'problems' : undefined,
		q: query?.trim() || undefined,
	})
	const title = plugin
		? m['plugin.logsTabTitle']({ label: pluginLabel ?? formatPluginNodeRoute(plugin) }, opts)
		: m['nav.pages.logs']({}, opts)
	navigation.openTab({ path, title })
}

export function openConsoleLogsDrawer(session: WorkspaceSession): void {
	void session.openConsoleLogs().catch((cause: unknown) => session.report(cause))
}
