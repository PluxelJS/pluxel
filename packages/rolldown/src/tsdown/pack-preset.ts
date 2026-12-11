import type { UserConfig } from 'vite-plus/pack'

/**
 * Standard `tsdown` preset for Pluxel plugin packages.
 *
 * Preserves all native `vite-plus/pack` fields while disabling `dts` and `.map`
 * emission by default (`./control` declarations are owned by `pluxel:control`,
 * and `.map` files are excluded from published plugin tarballs).
 */
export function definePluxelPluginPack(config: UserConfig = {}): UserConfig {
	return {
		tsconfig: './tsconfig.json',
		dts: false,
		format: ['esm'],
		sourcemap: false,
		clean: true,
		minify: true,
		treeshake: true,
		...config,
	}
}
