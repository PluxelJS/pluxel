import { expect, it } from 'vitest'
import { pluginNodeAddressEqual, type PluginNodeAddress } from '@pluxel/core'
import {
	buildOutboundHttpNodeHref,
	PLUGIN_OUTBOUND_HTTP_PATH,
} from '../../src/app/outbound-http/paths'
import {
	outboundHttpFormValues,
	readOutboundHttpForm,
} from '../../src/app/outbound-http/settingsForm'
import { buildPluginDetailHref, parsePluginDetailHref } from '../../src/workbench/paths'

const OrdersTarget: PluginNodeAddress = {
	definition: {
		entry: { kind: 'source-entry', sourceSpace: 'app', path: 'plugins/orders.ts' },
		exportName: 'OrdersPlugin',
	},
	variant: 'fork',
	forkId: 'east',
}

it('uses canonical readable Plugin node routes for detail pages', () => {
	const href = buildPluginDetailHref(OrdersTarget, '/config')
	expect(href).toBe('/plugins/v1/fork/east/source/OrdersPlugin/app/2/plugins/orders.ts/config')

	const parsed = parsePluginDetailHref(href)
	expect(parsed?.path).toBe('/config')
	expect(parsed && pluginNodeAddressEqual(parsed.target, OrdersTarget)).toBe(true)
	expect(parsePluginDetailHref('/plugins/source%3Aapp%2Forders.ts%3A%3AOrdersPlugin')).toBe(
		undefined,
	)
})

it('uses the entire canonical node in outbound HTTP links and preserves explicit deny and direct settings', () => {
	const owner: PluginNodeAddress = {
		definition: {
			entry: { kind: 'package-root', packageName: '@example/reports' },
			exportName: 'Reports',
		},
		variant: 'fork',
		forkId: 'staging',
	}
	const url = new URL(buildOutboundHttpNodeHref(owner), 'https://workbench.test')
	expect(parsePluginDetailHref(url.pathname)).toEqual({
		target: owner,
		path: PLUGIN_OUTBOUND_HTTP_PATH,
	})
	expect(
		readOutboundHttpForm(outboundHttpFormValues({ allowedOrigins: [], proxyUrl: null })),
	).toEqual({
		allowedOrigins: [],
		proxyUrl: null,
	})
	expect(readOutboundHttpForm(outboundHttpFormValues({}))).toBeNull()
})
