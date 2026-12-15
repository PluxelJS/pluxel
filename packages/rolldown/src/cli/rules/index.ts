import { readWorkspacePackageJson } from '../package-json'
import type { RuleContext, RuleMessages } from './types'
import { pluginDependencyRule } from './plugin-deps'
import { workbenchCapnwebRule } from './workbench-capnweb'
import { addControlExport, assertControlCorePeer, controlEntry } from '../control-exports'

const RULES = [pluginDependencyRule, workbenchCapnwebRule] as const

export async function runRules(context: RuleContext): Promise<RuleMessages> {
	const pkg = await readWorkspacePackageJson(context.packageJsonPath)
	if (context.control) assertControlCorePeer(pkg, context.packageJsonPath)
	const messages: string[] = []
	const pluxel =
		pkg.pluxel && typeof pkg.pluxel === 'object' ? (pkg.pluxel as Record<string, unknown>) : {}
	if (
		context.artifactRoot !== undefined &&
		(pluxel.artifactRoot !== context.artifactRoot ||
			pluxel.nodeArtifacts !== true ||
			pluxel.workbenchArtifacts !== context.workbenchArtifacts)
	) {
		messages.push(
			`Set pluxel.artifactRoot to ${JSON.stringify(context.artifactRoot)}, pluxel.nodeArtifacts to true and pluxel.workbenchArtifacts to ${String(context.workbenchArtifacts)} before packaging.`,
		)
	}
	if (context.control && context.artifactRoot !== undefined) {
		const directory =
			context.artifactRoot === '.' ? './control' : `./${context.artifactRoot}/control`
		const entry = controlEntry(directory)
		const exports = addControlExport(pkg.exports, entry, pluxel.control, 'exports')
		const publishConfig =
			pkg.publishConfig && typeof pkg.publishConfig === 'object'
				? (pkg.publishConfig as Record<string, unknown>)
				: undefined
		const publishExports =
			publishConfig?.exports === undefined
				? undefined
				: addControlExport(publishConfig.exports, entry, pluxel.control, 'publishConfig.exports')
		if (
			pluxel.control !== `${directory}/manifest.json` ||
			JSON.stringify(pkg.exports) !== JSON.stringify(exports) ||
			(publishExports && JSON.stringify(publishConfig!.exports) !== JSON.stringify(publishExports))
		) {
			messages.push(
				`Declare pluxel.control as ${directory}/manifest.json and the matching ./control export before packaging.`,
			)
		}
	}

	for (const rule of RULES) {
		const result = await rule(pkg, context)
		if (!result || result.length === 0) continue
		messages.push(...result)
	}

	if (messages.length === 0) return undefined

	return messages
}
