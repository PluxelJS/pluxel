import type { HostRuntime, HostTarget } from '@pluxel/core/plugin-targets'
import { minifySync, transformSync, type MinifyResult } from 'rolldown/utils'

export const PLUXEL_IMPORT_META_HINT = 'import.meta.pluxel'

export function createPluxelMetaDefine(runtime: HostRuntime): Record<string, string> {
	const target = JSON.stringify(runtime.target)
	const catalog = JSON.stringify(runtime.catalog)
	const whole = JSON.stringify({ target: runtime.target, catalog: runtime.catalog })
	return {
		'import.meta.pluxel.target': target,
		'import.meta.pluxel.catalog': catalog,
		'import.meta.pluxel': whole,
	}
}

export function createPluxelTargetOnlyDefine(target: HostTarget): Record<string, string> {
	return {
		'import.meta.pluxel.target': JSON.stringify(target),
	}
}

/**
 * Fold `import.meta.pluxel.target` and eliminate dead target branches for static import analysis
 * (`pluxel lint` and `vp pack` target checks), leaving `catalog` branches intact.
 */
export function pruneCodeForTarget(code: string, filename: string, target: HostTarget): string {
	if (!code.includes(PLUXEL_IMPORT_META_HINT)) return code
	const cleanFile = filename.split('?', 1)[0] || 'module.ts'
	const transformed = transformSync(cleanFile, code, {
		define: createPluxelTargetOnlyDefine(target),
		decorator: { legacy: true },
		sourcemap: false,
	})
	if (transformed.errors.length > 0) return code
	const minified = minifySync('module.mjs', transformed.code, {
		mangle: false,
		compress: { unused: true },
		codegen: { removeWhitespace: false },
		sourcemap: false,
	})
	if (minified.errors.length > 0) return transformed.code
	return minified.code
}

/**
 * Fold `import.meta.pluxel` and prune dead branches on post-TS JavaScript modules in `vite dev`
 * before `vite:import-analysis` resolves dynamic `import('node:...')` calls.
 */
export function pruneJsForDevRuntime(
	code: string,
	id: string,
	runtime: HostRuntime,
): { code: string; map: MinifyResult['map'] } | null {
	if (!code.includes(PLUXEL_IMPORT_META_HINT)) return null
	// Vite chains both maps back to this module for script input verification.
	const file = id.split('?', 1)[0]!
	const transformed = transformSync(file, code, {
		lang: 'js',
		define: createPluxelMetaDefine(runtime),
		sourcemap: true,
	})
	if (transformed.errors.length > 0) return null
	const minified = minifySync(file, transformed.code, {
		mangle: false,
		compress: { unused: true },
		codegen: { removeWhitespace: false },
		sourcemap: true,
		...(transformed.map ? { inputMap: transformed.map } : {}),
	})
	if (minified.errors.length > 0) return null
	return {
		code: minified.code,
		map: minified.map,
	}
}
