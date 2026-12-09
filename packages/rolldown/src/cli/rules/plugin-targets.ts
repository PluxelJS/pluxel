import { hostTargets, parsePluginTargets } from '@pluxel/core/plugin-targets'
import type { WorkspacePackageJson } from '../../workspace/package-json'
import type { PluginTargetAnalysis, Witness } from '../../plugin-targets/analysis'
import type { ManifestIssue } from '../manifest-issues'

export function describeTargetWitness({ target, kind, chain }: Witness): string {
	return `${target} (${kind}): ${chain.join(' → ')}`
}

export function collectPluginTargetIssues(
	manifest: WorkspacePackageJson,
	{ compatibleTargets, witnesses }: PluginTargetAnalysis,
	output = false,
): { issues: ManifestIssue[]; notices: string[] } {
	let declared: ReturnType<typeof parsePluginTargets>
	try {
		declared = parsePluginTargets((manifest.pluxel as { targets?: unknown })?.targets)
	} catch (error) {
		return {
			issues: [{ message: error instanceof Error ? error.message : String(error) }],
			notices: [],
		}
	}
	const issues: ManifestIssue[] = []
	const notices: string[] = []
	if (declared === undefined) {
		if (compatibleTargets.length !== hostTargets.length) {
			const evidence = witnesses.filter(({ kind }) => kind !== 'dynamic-node-builtin')
			const found = evidence.map(describeTargetWitness).join('\n')
			if (compatibleTargets.length === 0) {
				issues.push({
					message: `pluxel.targets: no compatible target for these imports. Isolate the conflicting dependencies.\n${found}`,
				})
			} else {
				const value = JSON.stringify(compatibleTargets)
				const message = output
					? `Generated output requires pluxel.targets: ${value}. Review the generated imports and declare the supported targets.\n${found}`
					: `Declare pluxel.targets: ${value} or make these imports portable.\n${found}`
				issues.push({
					message,
					...(output ? {} : { edit: { path: ['pluxel', 'targets'], value: compatibleTargets } }),
				})
			}
		}
		const dynamic = new Set(
			witnesses
				.filter(({ kind }) => kind === 'dynamic-node-builtin')
				.map(({ chain }) => chain.join(' → ')),
		)
		for (const chain of dynamic)
			notices.push(`Warning: guard the dynamic Node builtin import by runtime capability. ${chain}`)
	} else {
		for (const witness of witnesses) {
			if (!declared.includes(witness.target) || witness.kind === 'dynamic-node-builtin') continue
			const evidence = describeTargetWitness(witness)
			if (witness.kind === 'node-builtin') {
				const guidance =
					witness.target === 'cloudflare'
						? 'Verify nodejs_compat and the required APIs in workerd.'
						: 'Verify the Node builtin on each supported embedded engine.'
				notices.push(`Warning: ${evidence}. ${guidance}`)
			} else {
				issues.push({
					message: `pluxel.targets ${JSON.stringify(declared)} conflicts with ${evidence}`,
				})
			}
		}
		if (!output && declared.length === 1 && declared[0] === 'node' && witnesses.length === 0)
			notices.push(
				'Hint: pluxel.targets ["node"] has no detected platform imports. Keep it if the package requires the Node runtime model.',
			)
	}
	return { issues, notices }
}
