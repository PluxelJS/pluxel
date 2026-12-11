import type { UserConfig } from 'vite-plus/pack'

/**
 * Standard `tsdown` preset for Pluxel plugin packages.
 *
 * Preserves all native `vite-plus/pack` fields, emits external `.d.mts` declarations
 * by default (automatically using Oxc when `tsconfig` enables `isolatedDeclarations`,
 * or `pluxel build`'s content-addressed DTS cache under TS7), and disables `.map`
 * emission because published plugin tarballs exclude source map files.
 *
 * Private workspace-only plugins that expose source types directly should pass `dts: false`.
 */
export function definePluxelPluginPack(config: UserConfig = {}): UserConfig {
	return {
		tsconfig: './tsconfig.json',
		dts: true,
		format: ['esm'],
		sourcemap: false,
		clean: true,
		minify: true,
		treeshake: true,
		...config,
	}
}
