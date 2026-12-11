import type { PluginDependencyMode } from '../compiler/semantics'
import { relative, dirname } from 'node:path'
import type { ResolvedConfig } from 'vite-plus/pack'
import { runRules } from '../cli/rules'
import { validateWorkbenchCapnwebPeer } from './workbench-peer'
import type { BuildLogger } from '../cli/types'

export interface PluginDependencyMetadataOptions {
	packageJsonPath: string
	log: BuildLogger
	collectPlugins: () => Map<string, PluginDependencyMode>
	collectWorkbenchTargets: () => Promise<boolean>
	workbenchArtifacts: boolean
}

export function createPluginDependencyMetadataHook(
	options: PluginDependencyMetadataOptions,
): (config: ResolvedConfig) => Promise<void> {
	return async (config: ResolvedConfig) => {
		const plugins = options.collectPlugins()
		let version: string | undefined
		if (await options.collectWorkbenchTargets()) {
			version = await validateWorkbenchCapnwebPeer(options.packageJsonPath)
			options.log(`[build] Workbench capnweb target boundary verified at ${version}`)
		}
		const updates = await runRules({
			packageJsonPath: options.packageJsonPath,
			pluginUsages: plugins,
			workbenchCapnwebVersion: version,
			workbenchArtifacts: options.workbenchArtifacts,
			artifactRoot:
				relative(dirname(options.packageJsonPath), config.outDir).replaceAll('\\', '/') || '.',
			control: true,
		})
		for (const message of updates ?? []) options.log(`[build] ${message}`)
	}
}
