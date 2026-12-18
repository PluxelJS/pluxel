import { assertManifestIssues } from '../cli/manifest-issues.ts'
import { readRawManifest } from '../workspace/manifest.ts'
import type { WorkspacePackageJson } from '../workspace/package-json.ts'
import {
	parseLintGroupIssues,
	validateExplicitLintGroups,
	type PluxelLintGroups,
} from './lint-groups.ts'

/** Validate both inputs before applying explicit options over package declarations. */
export function resolveLintGroups({
	lint,
	packageJsonPath,
	manifest = packageJsonPath === undefined ? undefined : readLintManifest(packageJsonPath),
}: {
	lint?: unknown
	packageJsonPath?: string
	manifest?: WorkspacePackageJson
} = {}): PluxelLintGroups {
	const declared = parseLintGroupIssues(
		(manifest?.pluxel as { lint?: unknown } | undefined)?.lint,
		'pluxel.lint',
	)
	assertManifestIssues(
		packageJsonPath ?? 'package.json',
		declared.messages.map((message) => ({ message })),
		false,
	)

	return { ...declared.groups, ...validateExplicitLintGroups(lint) }
}

function readLintManifest(path: string): WorkspacePackageJson | undefined {
	try {
		const { data } = readRawManifest(path)
		if (!data || typeof data !== 'object' || Array.isArray(data))
			throw new TypeError('Expected a package manifest object')
		return data
	} catch (cause) {
		if (cause instanceof Error && 'code' in cause && cause.code === 'ENOENT') return undefined
		throw new Error(`Cannot read package manifest ${path}`, { cause })
	}
}
