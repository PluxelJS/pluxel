import type { HostTarget, PluginDefinitionAddress, PrebuildKey } from '@pluxel/core'

export type PluxelPrebuildModule = Readonly<{
	/** Physical module file path (query stripped). */
	id: string
	/** Transformed JavaScript source of the module in the current compilation. */
	code: string
}>

export type PluxelExtractCallsOptions = Readonly<{
	/** Package specifiers exporting the target declaration helper (for example `['@pluxel/commands/pluxel']`). */
	sources: readonly string[]
	/** Exported helper name to isolate and evaluate (for example `'definePluginCommands'`). */
	importedName: string
}>

export interface PluxelPrebuildContext {
	readonly root: string
	readonly target?: HostTarget
	/** All reachable modules in the bundle closure (plus resolved external plugin entries in `modules` delivery). */
	readonly modules: readonly PluxelPrebuildModule[]
	/** Concrete Plugin definitions discovered in this compilation. */
	readonly plugins: readonly PluginDefinitionAddress[]
	/** Register an external input file for watch/rebuild invalidation. */
	addWatchFile(file: string): void
	/**
	 * Import a package specifier from the application root in the exact native Node ESM realm
	 * shared by `evaluateTopLevelCalls`, preserving `WeakMap`-branded framework object identity.
	 */
	importModule<T = Record<string, unknown>>(specifier: string): Promise<T>
	/**
	 * Isolate, tree-shake, and evaluate top-level declarative helper calls in Node
	 * without executing runtime Host entrypoints, `@Plugin()` classes, or platform globals.
	 */
	evaluateTopLevelCalls<T = unknown>(options: PluxelExtractCallsOptions): Promise<readonly T[]>
}

export interface PluxelPrebuildContributor<T = any> {
	readonly name: string
	readonly key: PrebuildKey<T>
	build(ctx: PluxelPrebuildContext): T | undefined | Promise<T | undefined>
}
