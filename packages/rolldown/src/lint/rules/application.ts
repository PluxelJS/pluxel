import { readForkId } from '@pluxel/core/toolchain'
import { validateForkableContract } from '../../compiler/plugin-contracts.ts'
import {
	getNodeArrayField,
	getNodeField,
	getStaticPropertyName,
	unwrapExpression,
	type EstreeNode,
} from '../../compiler/ast.ts'
import {
	importsApplicationFactory,
	readApplicationSite,
	resolveApplicationConstant,
} from '../../compiler/application-ast.ts'
import {
	frameworkBinding,
	pluginClassBindings,
	readPlainObjectProperty,
	type Binding,
} from '../../compiler/plugin-ast.ts'
import { createRule, report, type SourceLintRule } from '../shared/rule.ts'

function extractNodeTarget(
	raw: EstreeNode,
	imports: ReadonlyMap<string, Binding>,
	moduleConstants: ReadonlyMap<string, EstreeNode>,
	seen = new Set<string>(),
): Readonly<{ node: EstreeNode; local: string; isNamespaceMember: boolean }> | undefined {
	const node = unwrapExpression(raw)
	if (!node) return undefined
	if (node.type === 'Identifier' && typeof node.name === 'string') {
		if (!seen.has(node.name)) {
			const init = moduleConstants.get(node.name)
			if (init) {
				seen.add(node.name)
				const resolved = extractNodeTarget(init, imports, moduleConstants, seen)
				if (resolved) return { ...resolved, node }
			}
		}
		return { node, local: node.name, isNamespaceMember: false }
	}
	if (node.type === 'MemberExpression' && node.computed !== true) {
		const obj = unwrapExpression(node.object)
		if (obj?.type === 'Identifier' && typeof obj.name === 'string') {
			return { node, local: obj.name, isNamespaceMember: true }
		}
		return undefined
	}
	if (node.type !== 'CallExpression' || node.optional === true) return undefined
	const callee = unwrapExpression(node.callee)
	if (!callee) return undefined
	if (
		frameworkBinding(callee, 'resolvePluginNodeAddress', imports) ||
		frameworkBinding(callee, 'resolvePluginDefinitionAddress', imports)
	) {
		const args = getNodeArrayField(node, 'arguments')
		return args.length === 1 && args[0]
			? extractNodeTarget(args[0], imports, moduleConstants, seen)
			: undefined
	}
	if (callee.type === 'MemberExpression' && callee.computed !== true && callee.optional !== true) {
		const method = getStaticPropertyName(callee.property, false)
		const args = getNodeArrayField(node, 'arguments')
		if (
			(method === 'nodeAddress' && (args.length === 0 || args.length === 1)) ||
			(method === 'definitionAddress' && args.length === 0) ||
			(method === 'fork' && args.length === 1)
		) {
			const obj = getNodeField(callee, 'object')
			return obj ? extractNodeTarget(obj, imports, moduleConstants, seen) : undefined
		}
	}
	return undefined
}

function isControlImportSource(source: string): boolean {
	return (
		source === '@pluxel/core' ||
		source.startsWith('@pluxel/core/') ||
		source === '@pluxel/host' ||
		source.startsWith('@pluxel/host/') ||
		source.endsWith('/control') ||
		source.includes('/control/')
	)
}

function literalBoolean(node: EstreeNode | null): boolean | undefined {
	return node?.type === 'Literal' && typeof node.value === 'boolean' ? node.value : undefined
}

// A later spread or dynamic key can replace a previously seen option.
function finalOption(options: EstreeNode, key: string): EstreeNode | undefined {
	const properties = getNodeArrayField(options, 'properties')
	for (let i = properties.length - 1; i >= 0; i--) {
		const property = properties[i]!
		if (property.type !== 'Property') return undefined
		const name = getStaticPropertyName(property.key, Boolean(property.computed))
		if (name === null) return undefined
		if (name === key) return getNodeField(property, 'value') ?? undefined
	}
	return undefined
}

const appAssemblyContract = createRule(
	{
		type: 'problem',
		docs: {
			description:
				'Validate flat plugins: [...] declarations in defineHostApplication / defineApplication (default nodes for forks, no duplicates, no bare objects, valid deploy: false options)',
		},
		messages: {
			bareObject:
				'`plugins` entries must be a Plugin class, `Plugin.fork(id)`, or `plugin(target, options)` — not a plain object literal.',
			duplicateDefault: 'Default node `{{name}}` is declared more than once in `plugins: [...]`.',
			duplicateFork:
				'Fork node `{{name}}.fork({{forkId}})` is declared more than once in `plugins: [...]`.',
			orphanFork:
				'Fork `{{name}}.fork(...)` requires its default node `{{name}}` to also be declared in `plugins: [...]` (use `plugin({{name}}, { autoStart: false })` if only the fork should start).',
			defaultDeploy: 'Only fork targets support `deploy`. Remove it from the default node.',
			nestedForks:
				'Declare forks as separate `Plugin.fork(id)` entries in `plugins`. The `forks` option is unsupported.',
			invalidForkId: '{{reason}}',
			notForkable: '{{name}} must declare `static readonly forkable = true` to use `.fork()`.',
			deployFalseAutoStart: 'A fork entry with `deploy: false` cannot set `autoStart: true`.',
			deployFalseOverrides:
				'A fork entry with `deploy: false` cannot declare `dependencyOverrides`.',
		},
	},
	[['@pluxel/host', 'plugins']],
	(context) => ({
		CallExpression(node) {
			const site = readApplicationSite(node, context.module, context.ancestors)
			if (!site) return
			const seenDefaults = new Set<string>()
			const seenForks = new Set<string>()
			const forks: Array<Readonly<{ baseName: string; node: EstreeNode }>> = []
			let hasSpreadOrDynamic = false

			for (const entry of site.plugins) {
				if (entry.kind === 'bare-object') {
					report(context, entry.node, 'bareObject')
					continue
				}
				const nested = entry.options && readPlainObjectProperty(entry.options, 'forks')
				if (nested) report(context, nested, 'nestedForks')
				if (entry.kind === 'unknown') {
					hasSpreadOrDynamic = true
					continue
				}
				if (entry.kind === 'default') {
					const deploy = entry.options && readPlainObjectProperty(entry.options, 'deploy')
					if (deploy) report(context, deploy, 'defaultDeploy')
					if (seenDefaults.has(entry.baseName)) {
						report(context, entry.node, 'duplicateDefault', { name: entry.baseName })
					} else {
						seenDefaults.add(entry.baseName)
					}
					continue
				}
				const cls = context.module.classesByName.get(entry.baseName)
				if (cls && !cls.abstract && !cls.declare && !site.shadowed.has(entry.baseName)) {
					const { marker, part } = pluginClassBindings(context.program, cls, [])
					if (marker && !part) {
						const result = validateForkableContract(cls, entry.baseName, 'plugin')
						if (!result.forkable && result.issues.length === 0)
							report(context, entry.node, 'notForkable', { name: entry.baseName })
					}
				}
				forks.push({ baseName: entry.baseName, node: entry.node })
				if (entry.forkId !== undefined) {
					try {
						readForkId(entry.forkId)
					} catch (cause) {
						report(context, entry.forkIdArg, 'invalidForkId', {
							reason: cause instanceof Error ? cause.message : String(cause),
						})
						continue
					}
					const forkKey = `${entry.baseName}\0${entry.forkId}`
					if (seenForks.has(forkKey)) {
						report(context, entry.node, 'duplicateFork', {
							name: entry.baseName,
							forkId: JSON.stringify(entry.forkId),
						})
					} else {
						seenForks.add(forkKey)
					}
				}
				if (entry.options) {
					const deploy = literalBoolean(
						resolveApplicationConstant(finalOption(entry.options, 'deploy'), site),
					)
					if (deploy === false) {
						const autoStart = finalOption(entry.options, 'autoStart')
						if (literalBoolean(resolveApplicationConstant(autoStart, site)) === true) {
							report(context, autoStart ?? entry.options, 'deployFalseAutoStart')
						}
						const overrides = finalOption(entry.options, 'dependencyOverrides')
						const value = resolveApplicationConstant(overrides, site)
						if (
							overrides &&
							value &&
							['ArrayExpression', 'ObjectExpression', 'Literal'].includes(value.type)
						) {
							report(context, overrides, 'deployFalseOverrides')
						}
					}
				}
			}

			if (!hasSpreadOrDynamic) {
				for (const fork of forks) {
					if (!seenDefaults.has(fork.baseName)) {
						report(context, fork.node, 'orphanFork', { name: fork.baseName })
					}
				}
			}
		},
	}),
	importsApplicationFactory,
)

const appExternalPlugins = createRule(
	{
		type: 'problem',
		docs: {
			description:
				'Disallow value-importing an unregistered Plugin class into externalPlugins; use import type + definePluginRef().nodeAddress() or a /control descriptor instead',
		},
		messages: {
			unregisteredValueImport:
				'`{{name}}` is value-imported from `{{source}}` for `externalPlugins` without being registered in `plugins: [...]`. Use `import type` with `definePluginRef<{{name}}>().nodeAddress()` or import a `/control` descriptor to avoid bundling the external plugin.',
		},
	},
	[['@pluxel/host', 'externalPlugins']],
	(context) => ({
		CallExpression(node) {
			const site = readApplicationSite(node, context.module, context.ancestors)
			if (!site || site.externalPlugins.length === 0) return
			const { imports, constants } = site
			const registered = new Set<string>()
			for (const entry of site.plugins)
				if (entry.kind === 'default' || entry.kind === 'fork') registered.add(entry.baseName)
			for (const element of site.externalPlugins) {
				const entry = unwrapExpression(element)
				if (entry?.type !== 'ObjectExpression') continue
				const targetExpr = readPlainObjectProperty(entry, 'target')
				if (!targetExpr) continue
				const target = extractNodeTarget(targetExpr, imports, constants)
				if (!target) continue
				if (!target.isNamespaceMember && registered.has(target.local)) continue
				const binding = imports.get(target.local)
				if (!binding || binding.typeOnly) continue
				if (binding.namespace !== target.isNamespaceMember) continue
				if (isControlImportSource(binding.source)) continue
				report(context, target.node, 'unregisteredValueImport', {
					name: target.isNamespaceMember
						? `${target.local}.${getStaticPropertyName(target.node.property, false) ?? ''}`
						: target.local,
					source: binding.source,
				})
			}
		},
	}),
	importsApplicationFactory,
)

export const applicationRules: Record<
	'app-assembly-contract' | 'app-external-plugins',
	SourceLintRule
> = {
	'app-assembly-contract': appAssemblyContract,
	'app-external-plugins': appExternalPlugins,
}
