import type {
	PluxelPackagePrebuildContext,
	PluxelPackagePrebuildContributor,
	PluxelPrebuildContext,
	PluxelPrebuildContributor,
} from '@pluxel/core/toolchain'
import {
	compileCommandSearchCorpus,
	mergeCommandSearchCorpora,
	type CommandSearchCorpus,
	type PrecompiledCommandSearch,
} from './internal/search'
import {
	CommandSearchCorpusPrebuild,
	CommandSearchPrebuild,
	extractCommandSearchCorpus,
	precompilePluginCommandsSearch,
	type ExtractCommandSearchCorpusOptions,
	type PrecompilePluginCommandsSearchOptions,
} from './pluxel/directory'

export {
	CommandSearchCorpusPrebuild,
	CommandSearchPrebuild,
	compileCommandSearchCorpus,
	extractCommandSearchCorpus,
	mergeCommandSearchCorpora,
	precompilePluginCommandsSearch,
	type CommandSearchCorpus,
	type ExtractCommandSearchCorpusOptions,
	type PrecompilePluginCommandsSearchOptions,
	type PrecompiledCommandSearch,
}

export type CommandsPackagePrebuildOptions = ExtractCommandSearchCorpusOptions
export type CommandsPrebuildOptions = PrecompilePluginCommandsSearchOptions

/**
 * Package-stage AOT contributor for `vp pack` (`pluginPackage({ prebuild: [commandsPackagePrebuild()] })`).
 * Emits a tokenizer-independent `CommandSearchCorpus` JSON fragment under `dist/prebuild/manifest.json`
 * so downstream applications never need to traverse or execute this package's JavaScript to build search.
 */
export function commandsPackagePrebuild(
	options?: CommandsPackagePrebuildOptions,
): PluxelPackagePrebuildContributor<CommandSearchCorpus> {
	const contributor: PluxelPackagePrebuildContributor<CommandSearchCorpus> = {
		name: 'pluxel:commands-search-corpus',
		key: CommandSearchCorpusPrebuild,
		async build(ctx: PluxelPackagePrebuildContext): Promise<CommandSearchCorpus | undefined> {
			const corpus = await ctx.evaluateDeclarations<CommandSearchCorpus>({
				sources: ['@pluxel/commands/pluxel'],
				importedName: 'definePluginCommands',
				transform: {
					module: '@pluxel/commands/pluxel',
					exportName: 'extractCommandSearchCorpus',
					...(options?.locales ? { args: [{ locales: options.locales }] } : {}),
				},
			})
			if (!corpus || corpus.entries.length === 0) return undefined
			return corpus
		},
	}
	return Object.freeze(contributor)
}

/**
 * Application-stage AOT contributor (`pluxelVite` / `pluxelApplication`) that collects verified
 * package-level `CommandSearchCorpus` fragments directly from disk, extracts any remaining
 * local/un-precompiled `definePluginCommands()` trees in an isolated Worker, merges them, and
 * compiles one compact `PrecompiledCommandSearch` using the application's tokenizer and locales.
 */
export function commandsPrebuild(
	options?: CommandsPrebuildOptions,
): PluxelPrebuildContributor<PrecompiledCommandSearch> {
	const contributor: PluxelPrebuildContributor<PrecompiledCommandSearch> = {
		name: 'pluxel:commands-search',
		key: CommandSearchPrebuild,
		async build(ctx: PluxelPrebuildContext): Promise<PrecompiledCommandSearch | undefined> {
			const packageFragments = await ctx.readPackageFragments(CommandSearchCorpusPrebuild)
			const coveredRoots = new Set(packageFragments.map((item) => item.package.root))

			const localCorpus = await ctx.evaluateDeclarations<CommandSearchCorpus>({
				sources: ['@pluxel/commands/pluxel'],
				importedName: 'definePluginCommands',
				excludePackageRoots: coveredRoots,
				transform: {
					module: '@pluxel/commands/pluxel',
					exportName: 'extractCommandSearchCorpus',
					...(options?.locales ? { args: [{ locales: options.locales }] } : {}),
				},
			})

			const allCorpora: CommandSearchCorpus[] = packageFragments.map((item) => item.value)
			if (localCorpus && localCorpus.entries.length > 0) {
				allCorpora.push(localCorpus)
			}
			if (allCorpora.length === 0) return undefined

			const merged = mergeCommandSearchCorpora(allCorpora)
			if (merged.entries.length === 0) return undefined
			return compileCommandSearchCorpus(merged, options)
		},
	}
	return Object.freeze(contributor)
}
