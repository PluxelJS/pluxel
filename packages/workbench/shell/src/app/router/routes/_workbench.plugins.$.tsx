import { formatPluginNodeRoute } from '@pluxel/core'
import { createFileRoute } from '@tanstack/react-router'
import { PLUGIN_OUTBOUND_HTTP_PATH } from '../../outbound-http/paths'
import { PluginScreen } from '../../plugins/detail/PluginScreen'
import { validatePluginDetailSearch } from '../pluginDetailSearch'
import { parsePluginDetailHref } from '../../../workbench/paths'
import { useCurrentPathname } from '../useCurrentRoute'

function PluginDetailRoute() {
	const parsed = parsePluginDetailHref(useCurrentPathname())
	const pluginRoute = parsed ? formatPluginNodeRoute(parsed.target) : ''
	return <PluginScreen key={pluginRoute} pluginRoute={pluginRoute} />
}

export const Route = createFileRoute('/_workbench/plugins/$')({
	validateSearch: validatePluginDetailSearch,
	staticData: {
		worksplit: {
			title: '插件详情',
			documentKey: ({ params }) => {
				const splat = typeof params._splat === 'string' ? params._splat : ''
				const parsed = parsePluginDetailHref(`/plugins/${splat}`)
				if (
					parsed &&
					(!parsed.path || parsed.path === '/config' || parsed.path === PLUGIN_OUTBOUND_HTTP_PATH)
				) {
					return JSON.stringify(['plugin-detail', formatPluginNodeRoute(parsed.target)])
				}
				return JSON.stringify([params])
			},
		},
	},
	component: PluginDetailRoute,
})
