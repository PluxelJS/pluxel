import { readLoadedNodeArtifacts } from '../node/packaged-artifacts'
import { resolveNodeModuleHost } from '@pluxel/services/internal'
import type { Plugin } from 'vite'
import type { HostVitePluginApi, HostViteCandidate } from '@pluxel/host-vite'
import { attachNodeSourceCompiler } from './node-compiler'

export {
	NodeArtifactCompiler,
	attachNodeArtifactCompiler,
	type NodeArtifactCandidate,
	type NodeArtifactCompilerAttachment,
	type NodeArtifactCompilerOptions,
} from './node-compiler'

export type NodeArtifactsOptions = Readonly<{ cacheDir?: string }>

/** Explicit Node artifact development support for hosts assembled by hostVite(). */
export function nodeArtifacts(options: NodeArtifactsOptions = {}): Plugin<HostVitePluginApi> {
	return {
		name: 'pluxel:node-artifacts',
		apply: 'serve',
		api: {
			pluxelHost: {
				async attach(input) {
					const backend = resolveNodeModuleHost(input.host.ctx)
					if (backend.hasArtifactConfiguration) return undefined
					const { host, server, catalog } = input
					backend.installLoadedArtifacts(await readLoadedNodeArtifacts(catalog.plugins))
					const watched = new Set<string>()
					const { compiler, dispose } = attachNodeSourceCompiler(
						host.ctx,
						{ ...options, root: server.config.root, watch: false },
						(paths) => {
							const fresh = paths.filter((path) => !watched.has(path))
							if (fresh.length === 0) return
							for (const path of fresh) watched.add(path)
							server.watcher.add(fresh)
						},
					)
					const prepareCandidate = async (
						candidate: typeof catalog,
					): Promise<HostViteCandidate> => {
						const artifacts = await readLoadedNodeArtifacts(candidate.plugins)
						const sources = await compiler.prepareCandidate()
						return {
							commit() {
								backend.installLoadedArtifacts(artifacts)
								sources.commit()
							},
							afterCommit: sources.afterCommit,
							rollback: sources.rollback,
						}
					}
					return {
						prepareCandidate,
						dispose,
						tracks: (file: string) => compiler.tracks(file),
					}
				},
			},
		},
	}
}
