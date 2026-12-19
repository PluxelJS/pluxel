export {
	createCommandManifest,
	diffCommandManifests,
	readCommandManifest,
	type CommandManifest,
	type CommandManifestChange,
	type CommandManifestEntry,
	type CommandManifestMember,
} from './adapters/manifest'
export { renderCommandDeclarations } from './adapters/declarations'
export {
	createCommandCatalog,
	precompileManifestSearch,
	type CommandCatalog,
	type CommandCatalogOptions,
	type PrecompileManifestSearchOptions,
} from './adapters/catalog'
export type {
	CommandSearchMode,
	CommandTokenizer,
	PrecompiledCommandSearch,
	PrecompiledDocRecord,
} from './internal/search'
export type { CommandApi } from './internal/command-api'
