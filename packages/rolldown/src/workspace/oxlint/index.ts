const PLUXEL_OXLINT_PLUGIN_NAME = 'pluxel'
const PLUXEL_OXLINT_SOURCE_PLUGIN_SPECIFIER = './packages/rolldown/src/workspace/oxlint/plugin.ts'

export function createPluxelSourceJsPluginEntry() {
	return {
		name: PLUXEL_OXLINT_PLUGIN_NAME,
		specifier: PLUXEL_OXLINT_SOURCE_PLUGIN_SPECIFIER,
	}
}

export function prefixPluxelRuleSet<TLevel extends 'off' | 'warn' | 'error'>(
	rules: Record<string, unknown>,
	level: TLevel = 'error' as TLevel,
) {
	return Object.fromEntries(
		Object.keys(rules).map((name) => [`${PLUXEL_OXLINT_PLUGIN_NAME}/${name}`, level]),
	) as Record<string, TLevel>
}

export { pluxelRules } from './plugin.ts'
export { pluxelOxlintIgnorePatterns } from './config.ts'
