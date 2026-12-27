import { RolldownMagicString, type ExistingRawSourceMap } from 'rolldown'

export { RolldownMagicString }

export type SourceMapOptions = Parameters<RolldownMagicString['generateMap']>[0]

/**
 * Materialize Rolldown's native `BindingSourceMap` into a plain `ExistingRawSourceMap`
 * object so own-property consumers (Vite dev sourcemap combining, object spread, JSON
 * serialization) observe every field.
 */
export function toSourceMap(
	output: RolldownMagicString,
	options: SourceMapOptions = { hires: true },
): ExistingRawSourceMap {
	const map = output.generateMap(options)
	return {
		version: map.version,
		...(map.file !== null ? { file: map.file } : {}),
		sources: map.sources,
		...(options?.includeContent
			? { sourcesContent: map.sourcesContent.map((entry) => entry ?? null) }
			: {}),
		names: map.names,
		mappings: map.mappings,
		...(map.x_google_ignoreList !== undefined
			? { x_google_ignoreList: map.x_google_ignoreList }
			: {}),
	}
}
