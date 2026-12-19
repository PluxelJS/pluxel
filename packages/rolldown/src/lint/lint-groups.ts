export const CONFIGURABLE_LINT_GROUPS = ['logging'] as const

export type ConfigurableLintGroup = (typeof CONFIGURABLE_LINT_GROUPS)[number]

export type PluxelLintGroups = Readonly<Partial<Record<ConfigurableLintGroup, boolean>>>

export function parseLintGroupIssues(
	value: unknown,
	field: string,
): { groups: PluxelLintGroups; messages: string[] } {
	const groups: Partial<Record<ConfigurableLintGroup, boolean>> = {}
	const messages: string[] = []
	if (value === undefined) return { groups, messages }
	if (
		!value ||
		typeof value !== 'object' ||
		(Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)
	) {
		messages.push(`${field} must be an object of configurable lint groups.`)
		return { groups, messages }
	}
	for (const key of Reflect.ownKeys(value)) {
		const name = String(key)
		if (key === 'correctness') {
			messages.push(`${field}.correctness is mandatory and cannot be configured.`)
			continue
		}
		const group = CONFIGURABLE_LINT_GROUPS.find((candidate) => candidate === key)
		if (group === undefined) {
			messages.push(
				`${field} has unknown lint group ${JSON.stringify(name)}. Configurable groups: ${CONFIGURABLE_LINT_GROUPS.join(', ')}.`,
			)
			continue
		}
		const enabled = (value as Record<string, unknown>)[group]
		if (typeof enabled !== 'boolean') {
			messages.push(`${field}.${group} must be a boolean.`)
			continue
		}
		groups[group] = enabled
	}
	return { groups, messages }
}

export function validateExplicitLintGroups(value: unknown, field = 'lint'): PluxelLintGroups {
	const parsed = parseLintGroupIssues(value, field)
	if (parsed.messages.length > 0) throw new TypeError(parsed.messages.join('\n'))
	return parsed.groups
}

// The synchronous config entry consumes only policy, never the compiler or rule implementations.
export const ruleCategories = {
	'plugin-declaration': 'correctness',
	'plugin-use-contract': 'correctness',
	'plugin-caller-view': 'correctness',
	'plugin-no-process-exit': 'correctness',
	'plugin-spec-sync': 'correctness',
	'plugin-config-usage': 'correctness',
	'plugin-di-contract': 'correctness',
	'plugin-init-contract': 'correctness',
	'plugin-ref-contract': 'correctness',
	'plugin-runtime-meta': 'correctness',
	'app-assembly-contract': 'correctness',
	'app-external-plugins': 'correctness',
	'log-no-rendered-error': 'logging',
	'log-canonical-error-prop': 'logging',
	'log-no-direct-get-logger': 'logging',
} as const

export type PluxelRuleName = keyof typeof ruleCategories
export const pluxelRuleNames: readonly PluxelRuleName[] = Object.keys(
	ruleCategories,
) as PluxelRuleName[]

export function isLintRuleEnabled(rule: PluxelRuleName, lint: PluxelLintGroups): boolean {
	const category = ruleCategories[rule]
	return category === 'correctness' || lint[category] !== false
}
