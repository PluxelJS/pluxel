export const PLUGIN_SEARCH_KEY = 'pluxel:plugin-search'
export const PLUGIN_SEARCH_EVENT = 'pluxel:set-plugin-search'
export const PLUGIN_STATUS_FILTER_KEY = 'pluxel:plugin-status-filter'
export const PLUGIN_STATUS_FILTER_EVENT = 'pluxel:set-plugin-status-filter'

export type PluginCatalogFilterPreset = 'all' | 'running' | 'stopped' | 'unavailable' | 'attention'

export function isPluginCatalogFilterPreset(value: unknown): value is PluginCatalogFilterPreset {
	return (
		value === 'all' ||
		value === 'running' ||
		value === 'stopped' ||
		value === 'unavailable' ||
		value === 'attention'
	)
}

export function statusFilterForPreset(preset: PluginCatalogFilterPreset) {
	switch (preset) {
		case 'all':
			return { running: true, stopped: true, unavailable: true, attentionOnly: false }
		case 'running':
			return { running: true, stopped: false, unavailable: false, attentionOnly: false }
		case 'stopped':
			return { running: false, stopped: true, unavailable: false, attentionOnly: false }
		case 'unavailable':
			return { running: false, stopped: false, unavailable: true, attentionOnly: false }
		case 'attention':
			return { running: true, stopped: true, unavailable: true, attentionOnly: true }
	}
}

export function dispatchPluginCatalogFilter(preset: PluginCatalogFilterPreset): void {
	if (typeof window === 'undefined') return
	// Persist immediately so a lazy-mounted PluginCatalog reads the preset on initial render.
	try {
		window.localStorage.setItem(
			PLUGIN_STATUS_FILTER_KEY,
			JSON.stringify(statusFilterForPreset(preset)),
		)
	} catch {}
	window.dispatchEvent(
		new CustomEvent<PluginCatalogFilterPreset>(PLUGIN_STATUS_FILTER_EVENT, { detail: preset }),
	)
}

export function dispatchPluginCatalogSearch(query: string): void {
	if (typeof window === 'undefined') return
	try {
		window.localStorage.setItem(PLUGIN_SEARCH_KEY, query)
	} catch {}
	window.dispatchEvent(new CustomEvent<string>(PLUGIN_SEARCH_EVENT, { detail: query }))
}
