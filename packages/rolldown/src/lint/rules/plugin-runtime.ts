import {
	getNodeArrayField,
	getNodeField,
	getStaticPropertyName,
	nodeSpan,
	readIdentifier,
	unwrapExpression,
	type EstreeNode,
} from '../../compiler/ast.ts'
import { classValueSite, configFieldsOf } from '../../compiler/config-declarations.ts'
import {
	constructorParameters,
	constructorTypeName,
	frameworkBinding,
	inspectModuleBindingReferences,
	pluginDeclarationPackages,
	isModuleBindingVisible,
	localAbstractPluginBase,
	participatesInPluginInheritance,
	pluginClassBindings,
	type Binding,
} from '../../compiler/plugin-ast.ts'
import {
	validateConstructorDependencies,
	validatePluginInit,
} from '../../compiler/plugin-contracts.ts'
import {
	createRule,
	report,
	importsPluginClasses,
	type SourceLintRule,
	type TextEdit,
} from '../shared/rule.ts'

function thisField(node: unknown): string | null {
	const expression = unwrapExpression(node)
	if (!expression || expression.type !== 'MemberExpression') return null
	if (getNodeField(expression, 'object')?.type !== 'ThisExpression') return null
	return getStaticPropertyName(expression.property, Boolean(expression.computed))
}

function configAccessSite(node: EstreeNode, ancestors: readonly EstreeNode[], earlyRead: boolean) {
	const site = classValueSite(node, ancestors)
	if (!site) return undefined
	let start = site.rootIndex
	if (site.member.type === 'MethodDefinition') {
		if (earlyRead && site.member.kind !== 'constructor') return undefined
		const methodBody = getNodeField(site.root, 'body')
		if (!methodBody || ancestors[++start] !== methodBody) return undefined
	} else if (site.member.type !== 'PropertyDefinition') {
		return undefined
	}
	for (let index = start; index < ancestors.length; index++) {
		const enclosing = ancestors[index]!
		if (
			enclosing.type === 'FunctionDeclaration' ||
			(enclosing.type === 'FunctionExpression' && (earlyRead || enclosing !== site.root)) ||
			(enclosing.type === 'ArrowFunctionExpression' && (earlyRead || enclosing !== site.root))
		)
			return undefined
	}
	return site
}

const pluginConfigUsage = createRule(
	{
		type: 'problem',
		fixable: 'code',
		docs: {
			description:
				'Prevent early reads of this.$use.config() fields and redundant ??/|| re-defaulting',
		},
		messages: {
			earlyRead:
				'`this.{{field}}` comes from `this.$use.config(...)`; do not read it in field initializers or constructors. Read it in `init()` or later methods.',
			redefault:
				'`this.{{field}}` already comes from schema-normalized config. Do not re-default it with `{{operator}}`.',
		},
	},
	['$use'],
	(context) => {
		if (!context.hasConfigUse) return {}

		function inspectDestructuredThis(
			pattern: EstreeNode | null,
			sourceExpr: EstreeNode | null,
		): void {
			if (pattern?.type !== 'ObjectPattern') return
			if (unwrapExpression(sourceExpr)?.type !== 'ThisExpression') return
			const site = configAccessSite(pattern, context.ancestors, true)
			if (!site) return
			const { names, calls } = configFieldsOf(site.body)
			if (calls.has(site.member)) return
			for (const prop of getNodeArrayField(pattern, 'properties')) {
				if (prop.type !== 'Property') continue
				const field = getStaticPropertyName(prop.key, Boolean(prop.computed))
				if (field && names.has(field)) {
					report(context, prop, 'earlyRead', { field })
				}
			}
		}

		function inspectRedefault(node: EstreeNode): void {
			const operator = node.operator
			if (operator !== '??' && operator !== '||' && operator !== '??=' && operator !== '||=') return
			const left = getNodeField(node, 'left')
			const field = thisField(left)
			if (!left || !field) return
			const site = configAccessSite(node, context.ancestors, false)
			if (!site || !configFieldsOf(site.body).names.has(field)) return
			let edits: readonly TextEdit[] | undefined
			if (operator === '??' || operator === '??=') {
				const [nodeStart, nodeEnd] = nodeSpan(node)
				const [leftStart, leftEnd] = nodeSpan(left)
				edits = [
					{
						start: nodeStart,
						end: nodeEnd,
						text: context.code.slice(leftStart, leftEnd),
					},
				]
			}
			report(context, node, 'redefault', { field, operator }, edits ? { edits } : undefined)
		}

		return {
			MemberExpression(node) {
				const field = thisField(node)
				if (!field) return
				const site = configAccessSite(node, context.ancestors, true)
				if (!site) return
				const { names, calls } = configFieldsOf(site.body)
				if (names.has(field) && !calls.has(site.member)) {
					report(context, node, 'earlyRead', { field })
				}
			},
			VariableDeclarator(node) {
				inspectDestructuredThis(getNodeField(node, 'id'), getNodeField(node, 'init'))
			},
			LogicalExpression: inspectRedefault,
			AssignmentExpression(node) {
				if (node.operator === '=') {
					inspectDestructuredThis(getNodeField(node, 'left'), getNodeField(node, 'right'))
				}
				inspectRedefault(node)
			},
		}
	},
)

const pluginDiContract = createRule(
	{
		type: 'problem',
		docs: {
			description:
				'Require Plugin and Part constructor dependencies to be unique direct value-imported or same-module Plugin references',
		},
		messages: {
			invalidParam: '{{reason}}',
			typeOnly: '{{reason}}',
			namespaceImport: '{{reason}}',
			unprovable: '{{reason}}',
			duplicate: '{{reason}}',
		},
	},
	[['@pluxel/core', 'constructor']],
	(context) => ({
		Program(program) {
			if (/\.d\.[cm]?ts$/i.test(context.filename)) return
			const { classes } = context.module
			const localPluginTypes = new Set<string>()
			const owners: EstreeNode[] = []
			for (const owner of classes) {
				const { marker, base, part } = pluginClassBindings(program, owner, [])
				const name = getStaticPropertyName(owner.id)
				if (
					name &&
					(marker || (owner.abstract && (base || localAbstractPluginBase(program, owner))))
				) {
					localPluginTypes.add(name)
				}
				if ((marker || part) && !owner.abstract && !owner.declare) owners.push(owner)
			}
			for (const owner of owners) {
				const className = getStaticPropertyName(owner.id) ?? '<anonymous>'
				const issues = validateConstructorDependencies(
					owner,
					className,
					context.module,
					localPluginTypes,
				)
				for (const issue of issues) {
					report(context, issue.node, issue.code, { reason: issue.message })
				}
			}
		},
	}),
	importsPluginClasses,
)

function collectModulePluginRefNames(
	program: EstreeNode,
	imports: ReadonlyMap<string, Binding>,
): Set<string> {
	const names = new Set<string>()
	for (const statement of getNodeArrayField(program, 'body')) {
		const decl =
			statement.type === 'ExportNamedDeclaration'
				? getNodeField(statement, 'declaration')
				: statement
		if (decl?.type !== 'VariableDeclaration' || decl.kind !== 'const') continue
		for (const item of getNodeArrayField(decl, 'declarations')) {
			const name = readIdentifier(item.id)
			const call = getNodeField(item, 'init')
			if (
				name &&
				call?.type === 'CallExpression' &&
				frameworkBinding(getNodeField(call, 'callee'), 'definePluginRef', imports)
			) {
				names.add(name)
			}
		}
	}
	return names
}

const pluginInitContract = createRule(
	{
		type: 'problem',
		docs: {
			description:
				'Validate init(setup: PluginInit) parameter usage, top-level optional/attachTo declarations, and synchronous attachTo callbacks',
		},
		messages: {
			paramPattern: '{{reason}}',
			abstractCall: '{{reason}}',
			invalidRefArg: '{{reason}}',
			asyncAttachTo: '{{reason}}',
			nonTopLevelCall: '{{reason}}',
			unsupportedMember: '{{reason}}',
			escapedParam: '{{reason}}',
			redeclaredParam: '{{reason}}',
		},
	},
	[['@pluxel/core', 'init']],
	(context) => ({
		Program(program) {
			if (/\.d\.[cm]?ts$/i.test(context.filename)) return
			const knownRefNames = collectModulePluginRefNames(program, context.module.imports)
			for (const cls of context.module.classes) {
				if (cls.declare) continue
				const { marker, part, base } = pluginClassBindings(program, cls, [])
				const isAbstractPlugin =
					cls.abstract === true && (Boolean(base) || participatesInPluginInheritance(program, cls))
				if (!marker && !part && !isAbstractPlugin) continue
				const className = getStaticPropertyName(cls.id) ?? '<anonymous>'
				const validated = validatePluginInit(cls, className, cls.abstract === true, knownRefNames)
				for (const issue of validated.issues) {
					report(context, issue.node, issue.code, { reason: issue.message })
				}
			}
		},
	}),
	importsPluginClasses,
)

type RefKind = 'definePluginRef' | 'defineServiceRef'

type RefTargetEntry = Readonly<{
	kind: RefKind
	binding: Binding
}>

function missingTypeImports(entries: readonly RefTargetEntry[]): Set<EstreeNode> {
	return new Set(
		entries.filter(({ binding }) => !binding.typeOnly).map(({ binding }) => binding.specifier),
	)
}

function canEraseDeclaration(
	specifiers: readonly EstreeNode[],
	missing: ReadonlySet<EstreeNode>,
): boolean {
	// With verbatimModuleSyntax, all-inline `import { type T }` can still load the package.
	return specifiers.every((specifier) => specifier.importKind === 'type' || missing.has(specifier))
}

function buildImportTypeEdits(
	code: string,
	declaration: EstreeNode,
	specifiers: readonly EstreeNode[],
	missing: ReadonlySet<EstreeNode>,
	whole: boolean,
): readonly TextEdit[] {
	if (!whole) {
		return [...missing].map((specifier) => {
			const [start] = nodeSpan(specifier)
			return { start, end: start, text: 'type ' }
		})
	}
	const [declStart] = nodeSpan(declaration)
	const edits: TextEdit[] = [{ start: declStart + 6, end: declStart + 6, text: ' type' }]
	for (const specifier of specifiers) {
		if (specifier.importKind !== 'type') continue
		const [specStart, specEnd] = nodeSpan(specifier)
		const match = code.slice(specStart, specEnd).match(/^type[ \t]+/)
		if (match) {
			edits.push({ start: specStart, end: specStart + match[0].length, text: '' })
		}
	}
	return edits
}

const pluginRefContract = createRule(
	{
		type: 'problem',
		fixable: 'code',
		docs: {
			description:
				'Validate definePluginRef<T>() and defineServiceRef<T>() placement, arguments, and type-only imports',
		},
		messages: {
			nonTopLevel: '{{helper}}<T>() must be assigned to a non-exported module-level const.',
			exported: '{{name}} ({{helper}}) must not be exported.',
			runtimeArgs: '{{helper}}<T>() takes no runtime arguments.',
			invalidTypeArg:
				'{{helper}}<T>() expects one simple type identifier (for example {{helper}}<AuditPlugin>()).',
			invalidTarget:
				'{{helper}}<{{name}}>() requires a direct named import (namespace and default imports are not supported).',
			unimportedService: 'defineServiceRef<{{name}}>() requires one direct imported service type.',
			typeOnly: 'Use a type-only import for {{names}} in {{helper}}().',
			mixed:
				'{{name}} is also used as a value or constructor dependency. Give definePluginRef() a separate type-only binding.',
		},
	},
	[
		['@pluxel/core', 'definePluginRef'],
		['@pluxel/core', 'defineServiceRef'],
	],
	(context) => {
		const topLevelRefCalls = new Map<
			EstreeNode,
			Readonly<{ kind: RefKind; name: string; exported: boolean }>
		>()

		return {
			Program(program) {
				if (/\.d\.[cm]?ts$/i.test(context.filename)) return
				const { imports, exportedLocals } = context.module
				for (const statement of getNodeArrayField(program, 'body')) {
					const isExportedStmt = statement.type === 'ExportNamedDeclaration'
					const decl = isExportedStmt ? getNodeField(statement, 'declaration') : statement
					if (decl?.type !== 'VariableDeclaration' || decl.kind !== 'const') continue
					for (const item of getNodeArrayField(decl, 'declarations')) {
						const name = readIdentifier(item.id)
						const call = getNodeField(item, 'init')
						if (!name || call?.type !== 'CallExpression') continue
						const callee = getNodeField(call, 'callee')
						const kind: RefKind | undefined = frameworkBinding(callee, 'definePluginRef', imports)
							? 'definePluginRef'
							: frameworkBinding(callee, 'defineServiceRef', imports)
								? 'defineServiceRef'
								: undefined
						if (!kind) continue
						topLevelRefCalls.set(call, {
							kind,
							name,
							exported: isExportedStmt || exportedLocals.has(name),
						})
					}
				}
			},
			CallExpression(node) {
				if (/\.d\.[cm]?ts$/i.test(context.filename)) return
				const { imports } = context.module
				const visible = (local: string): boolean => isModuleBindingVisible(local, context.ancestors)
				const callee = getNodeField(node, 'callee')
				const kind: RefKind | undefined = frameworkBinding(
					callee,
					'definePluginRef',
					imports,
					visible,
				)
					? 'definePluginRef'
					: frameworkBinding(callee, 'defineServiceRef', imports, visible)
						? 'defineServiceRef'
						: undefined
				if (!kind) return
				if (!topLevelRefCalls.has(node)) {
					report(context, node, 'nonTopLevel', { helper: kind })
				}
			},
			'Program:exit'(program) {
				if (/\.d\.[cm]?ts$/i.test(context.filename)) return
				const { classes, imports } = context.module
				if (topLevelRefCalls.size === 0) return

				const required = new Set<string>()
				for (const node of classes) {
					if (node.abstract || node.declare) continue
					const { base, marker, part } = pluginClassBindings(program, node, [])
					if (!base && !marker && !part) continue
					for (const parameter of constructorParameters(node)) {
						const name = constructorTypeName(parameter)
						if (name) required.add(name)
					}
				}

				const byDeclaration = new Map<EstreeNode, Map<string, RefTargetEntry>>()
				for (const [call, meta] of topLevelRefCalls) {
					if (meta.exported) {
						report(context, call, 'exported', { name: meta.name, helper: meta.kind })
					}
					if (getNodeArrayField(call, 'arguments').length > 0) {
						report(context, call, 'runtimeArgs', { helper: meta.kind })
						continue
					}
					const typeArgs = getNodeField(call, 'typeArguments')
					const params = typeArgs ? getNodeArrayField(typeArgs, 'params') : []
					const targetType = params.length === 1 ? params[0] : undefined
					const typeName =
						targetType?.type === 'TSTypeReference' && !getNodeField(targetType, 'typeArguments')
							? readIdentifier(targetType.typeName)
							: undefined
					if (!typeName) {
						report(context, call, 'invalidTypeArg', { helper: meta.kind })
						continue
					}
					const binding = imports.get(typeName)
					if (!binding) {
						if (meta.kind === 'defineServiceRef') {
							report(context, call, 'unimportedService', { name: typeName })
						}
						continue
					}
					if (binding.specifier.type !== 'ImportSpecifier') {
						report(context, binding.specifier, 'invalidTarget', {
							helper: meta.kind,
							name: typeName,
						})
						continue
					}
					if (binding.declaration.importKind === 'type') continue

					const hasValueRef =
						!binding.typeOnly &&
						inspectModuleBindingReferences(program, context.keys).valueNames.has(binding.local)
					if (meta.kind === 'definePluginRef') {
						if (!binding.typeOnly && (required.has(binding.local) || hasValueRef)) {
							report(context, binding.specifier, 'mixed', { name: binding.local })
							continue
						}
					} else if (hasValueRef) {
						// Service installer modules legitimately value-import a service they install while also declaring a ref.
						continue
					}

					let group = byDeclaration.get(binding.declaration)
					if (!group) {
						group = new Map()
						byDeclaration.set(binding.declaration, group)
					}
					const existing = group.get(binding.local)
					if (!existing || meta.kind === 'definePluginRef') {
						group.set(binding.local, { kind: meta.kind, binding })
					}
				}

				for (const [declaration, entryMap] of byDeclaration) {
					const group = [...entryMap.values()]
					const specifiers = getNodeArrayField(declaration, 'specifiers')
					const missing = missingTypeImports(group)
					const whole = canEraseDeclaration(specifiers, missing)
					if (!whole && missing.size === 0) continue
					const helper = group.some(({ kind }) => kind === 'definePluginRef')
						? 'definePluginRef'
						: 'defineServiceRef'
					const edits = buildImportTypeEdits(context.code, declaration, specifiers, missing, whole)
					report(
						context,
						declaration,
						'typeOnly',
						{
							names: group.map(({ binding }) => binding.local).join(', '),
							helper,
						},
						{ edits },
					)
				}
			},
		}
	},
	({ imports }) => {
		for (const binding of imports.values()) {
			if (
				!binding.typeOnly &&
				pluginDeclarationPackages.has(binding.source) &&
				(binding.namespace ||
					binding.imported === 'definePluginRef' ||
					binding.imported === 'defineServiceRef')
			)
				return true
		}
		return false
	},
)

export const pluginRuntimeRules: Record<
	'plugin-config-usage' | 'plugin-di-contract' | 'plugin-init-contract' | 'plugin-ref-contract',
	SourceLintRule
> = {
	'plugin-config-usage': pluginConfigUsage,
	'plugin-di-contract': pluginDiContract,
	'plugin-init-contract': pluginInitContract,
	'plugin-ref-contract': pluginRefContract,
}
