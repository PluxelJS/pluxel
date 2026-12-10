import type { TsdownPlugin, TsdownPluginOption } from 'vite-plus/pack'

type ResolvedPlugin = Exclude<
	Awaited<TsdownPluginOption>,
	false | null | void | TsdownPluginOption[]
>

export async function flattenPlugins(plugins: TsdownPluginOption): Promise<ResolvedPlugin[]> {
	const resolved = await plugins
	if (!resolved) return []
	if (Array.isArray(resolved)) {
		const children = await Promise.all(resolved.map(flattenPlugins))
		return children.flat()
	}
	return [resolved]
}

export async function replacePlugin(
	plugins: TsdownPluginOption,
	target: TsdownPlugin,
	replacement: TsdownPluginOption,
): Promise<TsdownPluginOption[]> {
	const resolved = await flattenPlugins(plugins)
	return resolved.map((plugin) => (plugin === target ? replacement : plugin))
}
