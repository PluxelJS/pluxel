import { realpathSync } from 'node:fs'
import { basename, isAbsolute, posix } from 'node:path'
import { HOST_TARGETS } from '@pluxel/core/plugin-targets'
import type { OutputChunk } from 'rolldown'
import type { TsdownPlugin } from 'vite-plus/pack'
import { assertManifestIssues } from '../cli/manifest-issues'
import { collectPluginTargetIssues } from '../cli/rules/plugin-targets'
import type { BuildLogger } from '../cli/types'
import { readRawManifest } from '../workspace/manifest'
import type { WorkspacePackageJson } from '../workspace/package-json'
import {
	analyzePluginTargets,
	parseTargetImports,
	importTargetWitness,
	type Witness,
} from './analysis'

export function packageTargetsPlugin({
	packageJsonPath,
	checked,
	watch,
	outDir,
	log,
	notices,
}: {
	packageJsonPath: string
	checked?: {
		manifest: WorkspacePackageJson
		sourceWitnesses: readonly Witness[]
		companionEntries?: ReadonlySet<string>
	}
	watch: boolean
	outDir: string
	log: BuildLogger
	notices: Set<string>
}): TsdownPlugin {
	let current = checked
	function reportNotice(message: string) {
		if (notices.has(message)) return
		notices.add(message)
		log(`[build] ${message}`)
	}
	return {
		name: 'pluxel:package-targets',
		buildStart: watch
			? {
					order: 'pre',
					handler() {
						notices.clear()
						this.addWatchFile(packageJsonPath)
						const manifest = readRawManifest(packageJsonPath).data
						const analysis = analyzePluginTargets(packageJsonPath, manifest, {
							outDir,
							watchFile: (path) => this.addWatchFile(path),
						})
						const { issues, notices: currentNotices } = collectPluginTargetIssues(
							manifest,
							analysis,
						)
						for (const notice of currentNotices) reportNotice(notice)
						assertManifestIssues(packageJsonPath, issues, false)
						current = {
							manifest,
							sourceWitnesses: analysis.witnesses,
							companionEntries: analysis.companionEntries,
						}
					},
				}
			: undefined,
		generateBundle: {
			order: 'post',
			handler(_, bundle) {
				if (!current) this.error(`[pluxel:targets] No checked package for ${packageJsonPath}`)
				const { manifest, sourceWitnesses, companionEntries } = current
				const witnesses: Witness[] = []
				const chunks = Object.values(bundle).filter(
					(chunk): chunk is OutputChunk =>
						chunk.type === 'chunk' && !/\.d\.[cm]?ts$/.test(chunk.fileName),
				)
				const byName = new Map(chunks.map((chunk) => [chunk.fileName, chunk]))
				const entries = companionEntries
				const names = entries && new Set([...entries].map((file) => basename(file)))
				const roots =
					entries && names
						? chunks.filter((chunk) =>
								[chunk.facadeModuleId, ...chunk.moduleIds].some(
									(id) => id !== null && names.has(basename(id)) && isCompanionModule(id, entries),
								),
							)
						: chunks
				if (companionEntries && roots.length === 0)
					this.error(
						`[pluxel:targets] Output has no chunk for the Plugin companion entry in ${packageJsonPath}`,
					)
				const pending = new Set(roots)
				for (const chunk of pending) {
					const imports = parseTargetImports(chunk.code, chunk.fileName)
					if (!imports)
						this.error(`[pluxel:targets] Cannot inspect generated chunk ${chunk.fileName}`)
					for (const { specifier, dynamic, reachableTargets } of imports) {
						if (!dynamic && specifier.startsWith('.')) {
							const child = byName.get(posix.join(posix.dirname(chunk.fileName), specifier))
							if (child) pending.add(child)
							continue
						}
						if (dynamic) continue
						for (const target of HOST_TARGETS) {
							if (reachableTargets && !reachableTargets.has(target)) continue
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
				const compatibleTargets = HOST_TARGETS.filter(
					(target) => !witnesses.some((witness) => witness.target === target),
				)
				const { issues, notices: outputNotices } = collectPluginTargetIssues(
					manifest,
					{ compatibleTargets, witnesses },
					true,
				)
				for (const notice of outputNotices) reportNotice(notice)
				if (issues.length > 0) this.error(issues.map(({ message }) => message).join('\n'))
			},
		},
	}
}

function isCompanionModule(id: string, entries: ReadonlySet<string>): boolean {
	if (entries.has(id)) return true
	if (!isAbsolute(id)) return false
	try {
		return entries.has(realpathSync(id))
	} catch {
		return false
	}
}
