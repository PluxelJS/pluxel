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
export type { CommandApi } from './internal/command-api'
