import { assertManifestIssues, type ManifestIssue } from '../cli/manifest-issues.ts'
import { readRawManifest } from '../workspace/manifest.ts'
import type { WorkspacePackageJson } from '../workspace/package-json.ts'
import { configsRules } from './rules/configs.ts'
import { importsRules } from './rules/imports.ts'
import { loggingRules } from './rules/logging.ts'
import { pluginPartsRules } from './rules/plugin-parts.ts'
import { pluginsRules } from './rules/plugins.ts'
import type { SourceLintRule } from './shared/rule.ts'

const ruleGroups: {
	correctness: typeof configsRules & typeof pluginsRules & typeof pluginPartsRules
	logging: typeof loggingRules & typeof importsRules
} = {
	correctness: { ...configsRules, ...pluginsRules, ...pluginPartsRules },
	logging: { ...loggingRules, ...importsRules },
}

export type PluxelRuleCategory = keyof typeof ruleGroups
export type ConfigurableLintGroup = Exclude<PluxelRuleCategory, 'correctness'>
export type PluxelLintGroups = Readonly<Partial<Record<ConfigurableLintGroup, boolean>>>
export type PluxelRuleName = {
	[Group in PluxelRuleCategory]: keyof (typeof ruleGroups)[Group]
}[PluxelRuleCategory]

type RulePolicy = Readonly<{
	category: PluxelRuleCategory
	mandatory: boolean
	remediation: 'fix' | 'suggestion' | 'diagnostic'
}>

const categories = Object.keys(ruleGroups) as PluxelRuleCategory[]
export const configurableLintGroups: ConfigurableLintGroup[] = categories.filter(
	(group) => group !== 'correctness',
)
const ruleEntries = categories.flatMap((category) =>
	Object.entries(ruleGroups[category]).map(([name, rule]) => {
		const { meta } = rule
		const policy: RulePolicy = {
			category,
			mandatory: category === 'correctness',
			remediation: meta.fixable ? 'fix' : meta.hasSuggestions ? 'suggestion' : 'diagnostic',
		}
		return { name: name as PluxelRuleName, rule, policy }
	}),
)

export const lintRules = Object.fromEntries(
	ruleEntries.map(({ name, rule }) => [name, rule]),
) as Record<PluxelRuleName, SourceLintRule>
export const pluxelRuleNames: PluxelRuleName[] = ruleEntries.map(({ name }) => name)
export const pluxelRulePolicy = Object.fromEntries(
	ruleEntries.map(({ name, policy }) => [name, policy]),
) as Record<PluxelRuleName, RulePolicy>

export function isLintRuleEnabled(rule: PluxelRuleName, lint: PluxelLintGroups): boolean {
	const { category } = pluxelRulePolicy[rule]
	return category === 'correctness' || lint[category] !== false
}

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
	const declared = parseLintGroups(
		(manifest?.pluxel as { lint?: unknown } | undefined)?.lint,
		'pluxel.lint',
	)
	assertManifestIssues(packageJsonPath ?? 'package.json', declared.issues, false)

	const explicit = parseLintGroups(lint, 'lint')
	if (explicit.issues.length > 0)
		throw new TypeError(explicit.issues.map(({ message }) => message).join('\n'))
	return { ...declared.groups, ...explicit.groups }
}

function parseLintGroups(
	value: unknown,
	field: string,
): { groups: PluxelLintGroups; issues: ManifestIssue[] } {
	const groups: Partial<Record<ConfigurableLintGroup, boolean>> = {}
	const issues: ManifestIssue[] = []
	if (value === undefined) return { groups, issues }
	if (
		!value ||
		typeof value !== 'object' ||
		(Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)
	) {
		issues.push({ message: `${field} must be an object of configurable lint groups.` })
		return { groups, issues }
	}
	for (const key of Reflect.ownKeys(value)) {
		const name = String(key)
		if (key === 'correctness') {
			issues.push({ message: `${field}.correctness is mandatory and cannot be configured.` })
			continue
		}
		const group = configurableLintGroups.find((candidate) => candidate === key)
		if (group === undefined) {
			issues.push({
				message: `${field} has unknown lint group ${JSON.stringify(name)}. Configurable groups: ${configurableLintGroups.join(', ')}.`,
			})
			continue
		}
		const enabled = (value as Record<string, unknown>)[group]
		if (typeof enabled !== 'boolean') {
			issues.push({ message: `${field}.${group} must be a boolean.` })
			continue
		}
		groups[group] = enabled
	}
	return { groups, issues }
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
