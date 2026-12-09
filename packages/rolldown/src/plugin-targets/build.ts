import { hostTargets } from '@pluxel/core/plugin-targets'
import type { TsdownPlugin } from 'vite-plus/pack'
import { assertManifestIssues } from '../cli/manifest-issues'
import { collectPluginTargetIssues } from '../cli/rules/plugin-targets'
import type { BuildLogger } from '../cli/types'
import { parseStandaloneWithLang } from '../rolldown/plugins/pluginUtils'
import { readRawManifest } from '../workspace/manifest'
import type { WorkspacePackageJson } from '../workspace/package-json'
import {
	analyzePluginTargets,
	collectTargetImportsFromAst,
	importTargetWitness,
	type Witness,
} from './analysis'

export function pluginPackageTargets(packageJsonPath: string, log: BuildLogger): TsdownPlugin {
	let manifest: WorkspacePackageJson
	let sourceWitnesses: readonly Witness[] = []
	return {
		name: 'pluxel:plugin-package-targets',
		buildStart: {
			order: 'pre',
			handler() {
				this.addWatchFile(packageJsonPath)
				manifest = readRawManifest(packageJsonPath).data
				const analysis = analyzePluginTargets(packageJsonPath, manifest)
				sourceWitnesses = analysis.witnesses
				const { issues, notices } = collectPluginTargetIssues(manifest, analysis)
				for (const notice of notices) log(`[build] ${notice}`)
				assertManifestIssues(packageJsonPath, issues, false)
			},
		},
		generateBundle: {
			order: 'post',
			handler(_, bundle) {
				const witnesses: Witness[] = []
				for (const chunk of Object.values(bundle)) {
					if (chunk.type !== 'chunk' || /\.d\.[cm]?ts$/.test(chunk.fileName)) continue
					const ast = parseStandaloneWithLang(chunk.code, chunk.fileName)
					if (!ast) this.error(`[pluxel:targets] Cannot inspect generated chunk ${chunk.fileName}`)
					for (const { specifier, dynamic } of collectTargetImportsFromAst(ast, true)) {
						if (dynamic) continue
						for (const target of hostTargets) {
							const witness = importTargetWitness(target, specifier, false, [
								chunk.fileName,
								specifier,
							])
							if (!witness) continue
							if (
								sourceWitnesses.some(
									(source) =>
										source.target === target &&
										source.kind === witness.kind &&
										source.chain.at(-1) === specifier,
								)
							)
								continue
							witnesses.push(witness)
						}
					}
				}
				const compatibleTargets = hostTargets.filter(
					(target) => !witnesses.some((witness) => witness.target === target),
				)
				const { issues, notices } = collectPluginTargetIssues(
					manifest,
					{ compatibleTargets, witnesses },
					true,
				)
				for (const notice of notices) log(`[build] ${notice}`)
				if (issues.length > 0) this.error(issues.map(({ message }) => message).join('\n'))
			},
		},
	}
}
