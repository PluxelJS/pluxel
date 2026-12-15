import type { WorkspacePackageJson } from '../../workspace/package-json'
import type { RuleContext } from './types'

/** Generated publication fact consumed by production source admission. */
export function workbenchCapnwebRule(
	pkg: WorkspacePackageJson,
	context: RuleContext,
): string[] | undefined {
	const field = pkg.pluxel
	const manifest =
		field && typeof field === 'object' && !Array.isArray(field)
			? (field as Record<string, unknown>)
			: {}
	const key = 'workbenchCapnweb'
	const next = context.workbenchCapnwebVersion
	if (manifest[key] === next) return undefined
	return [
		next
			? `Declare pluxel.${key} as ${JSON.stringify(next)} before packaging.`
			: `Remove the stale pluxel.${key} marker before packaging.`,
	]
}
