import type { PluxelPrebuildContext, PluxelPrebuildContributor } from '@pluxel/rolldown/prebuild'
import type { PrecompiledCommandSearch } from './internal/search'
import type { AnyCommandDef, CommandGroup } from './pluxel/definition'
import {
	CommandSearchPrebuild,
	precompilePluginCommandsSearch,
	type PrecompilePluginCommandsSearchOptions,
} from './pluxel/directory'

export {
	CommandSearchPrebuild,
	precompilePluginCommandsSearch,
	type PrecompilePluginCommandsSearchOptions,
	type PrecompiledCommandSearch,
}

export type CommandsPrebuildOptions = PrecompilePluginCommandsSearchOptions

/**
 * Pluxel build-time AOT contributor that discovers reachable `definePluginCommands()` trees
 * across the application bundle closure and pre-tokenizes them across their `#i18n` locales.
 */
export function commandsPrebuild(
	options?: CommandsPrebuildOptions,
): PluxelPrebuildContributor<PrecompiledCommandSearch> {
	const contributor: PluxelPrebuildContributor<PrecompiledCommandSearch> = {
		name: 'pluxel:commands-search',
		key: CommandSearchPrebuild,
		async build(ctx: PluxelPrebuildContext): Promise<PrecompiledCommandSearch | undefined> {
			const definitions = await ctx.evaluateTopLevelCalls<CommandGroup | AnyCommandDef>({
				sources: ['@pluxel/commands/pluxel'],
				importedName: 'definePluginCommands',
			})
			if (definitions.length === 0) return undefined
			const runtimeMod = await ctx
				.importModule<{
					precompilePluginCommandsSearch?: typeof precompilePluginCommandsSearch
				}>('@pluxel/commands/pluxel')
				.catch((): undefined => undefined)
			const precompile =
				runtimeMod?.precompilePluginCommandsSearch ?? precompilePluginCommandsSearch
			return precompile(definitions, options)
		},
	}
	return Object.freeze(contributor)
}
