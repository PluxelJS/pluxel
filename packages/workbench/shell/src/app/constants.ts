export const PLUGIN_SEARCH_KEY = 'pluxel:plugin-search'
export const PLUGIN_STATUS_FILTER_KEY = 'pluxel:plugin-status-filter'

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
