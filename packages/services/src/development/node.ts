import { readLoadedNodeArtifacts } from '../node/packaged-artifacts'
import type { Context } from '@pluxel/core'
import { NodeModuleHost } from '../node/token'
import type { Plugin } from 'vite'
import type { HostVitePluginApi, HostViteCandidate } from '@pluxel/host-vite'
import { NodeArtifactCompiler, type NodeArtifactCompilerOptions } from './node-compiler'

export { NodeArtifactCompiler, type NodeArtifactCompilerOptions } from './node-compiler'

/** Attaches one shared source compiler to an installed NodeModules backend. The caller owns disposal. */
export function attachNodeArtifactCompiler(
	ctx: Context,
	options: NodeArtifactCompilerOptions = {},
): Readonly<{ dispose(): Promise<void> }> {
	const { dispose } = attachCompiler(ctx, options)
	return Object.freeze({ dispose })
}

function attachCompiler(
	ctx: Context,
	options: NodeArtifactCompilerOptions,
	observe?: (paths: readonly string[]) => void,
) {
	if (ctx !== ctx.root) throw new TypeError('Node artifact host requires a root Context')
	const backend = ctx.root.service(NodeModuleHost)
	if (backend.hasArtifactConfiguration)
		throw new TypeError('Node source compilation conflicts with explicit artifact configuration')
	const compiler = new NodeArtifactCompiler(ctx, options, observe)
	const detach = backend.attachSourceBinder((declaration, onUpdate, onError) =>
		compiler.watchNodeModule(declaration, onUpdate, onError),
	)
	let closeTask: Promise<void> | undefined
	return {
		compiler,
		dispose: () => {
			if (!closeTask) {
				detach()
				closeTask = compiler.dispose()
			}
			return closeTask
		},
	}
}

/** Explicit Node artifact development support for hosts assembled by host(). */
export function nodeArtifacts(
	options: Readonly<{ cacheDir?: string }> = {},
): Plugin<HostVitePluginApi> {
	return {
		name: 'pluxel:node-artifacts',
		apply: 'serve',
		api: {
			pluxelHost: {
				async attach(input) {
					const backend = input.host.ctx.service(NodeModuleHost)
					if (backend.hasArtifactConfiguration) return undefined
					const { host, server, catalog } = input
					backend.installLoadedArtifacts(await readLoadedNodeArtifacts(catalog.plugins))
					const { compiler, dispose } = attachCompiler(
						host.ctx,
						{ ...options, root: server.config.root, watch: false },
						(paths) => server.watcher.add([...paths]),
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
