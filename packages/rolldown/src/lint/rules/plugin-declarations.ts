import {
	getNodeArrayField,
	getNodeField,
	getStaticPropertyName,
	isNodeLike,
	nodeSpan,
	readIdentifier,
	unwrapExpression,
	type EstreeNode,
} from '../../compiler/ast.ts'
import {
	dollarUseCall,
	findForkableMembers,
	inspectModuleBindingReferences,
	isModuleBindingVisible,
	localAbstractPluginBase,
	participatesInPluginInheritance,
	pluginClassBindings,
	type Binding,
} from '../../compiler/plugin-ast.ts'
import {
	findLocalPartCycles,
	validateCallerViewMembers,
	validateClassPartOccurrences,
	validateForkableContract,
	validatePluginMarker,
	type PluginClassRole,
	type ValidatedPartOccurrence,
} from '../../compiler/plugin-contracts.ts'
import { ALLOWED_TOP_LEVEL_CLASS_WRAPPERS } from '../shared/constants.ts'
import {
	createRule,
	report,
	importsPluginClasses,
	lineIndentAt,
	type SourceLintRule,
	type TextEdit,
} from '../shared/rule.ts'

function enclosingExportStatement(program: EstreeNode, classNode: EstreeNode): EstreeNode {
	for (const statement of getNodeArrayField(program, 'body')) {
		if (statement === classNode) return statement
		if (
			(statement.type === 'ExportNamedDeclaration' ||
				statement.type === 'ExportDefaultDeclaration') &&
			getNodeField(statement, 'declaration') === classNode
		) {
			return statement
		}
	}
	return classNode
}

function buildAddPluginDecoratorEdits(
	program: EstreeNode,
	code: string,
	classNode: EstreeNode,
	className: string,
	base: Binding,
	imports: ReadonlyMap<string, Binding>,
	keys: Parameters<typeof inspectModuleBindingReferences>[1],
	providesTokenName?: string,
): readonly TextEdit[] | undefined {
	const refs = inspectModuleBindingReferences(program, keys)
	if (refs.decoratedClasses.has(className)) return undefined
	const marker = [...imports.values()].find(
		(binding) =>
			binding.source === base.source && !binding.typeOnly && binding.imported === 'Plugin',
	)
	const local = marker?.local ?? (base.namespace ? `${base.local}.Plugin` : 'Plugin')
	const addImport = !marker && !base.namespace
	if (addImport && !refs.pluginNameAvailable) return undefined

	const statement = enclosingExportStatement(program, classNode)
	const [stmtStart] = nodeSpan(statement)
	const indent = lineIndentAt(code, stmtStart)
	const decoratorArgs = providesTokenName ? `{ provides: ${providesTokenName} }` : ''
	const edits: TextEdit[] = []
	if (addImport) {
		const [, specEnd] = nodeSpan(base.specifier)
		edits.push({ start: specEnd, end: specEnd, text: ', Plugin' })
	}
	edits.push({
		start: stmtStart,
		end: stmtStart,
		text: `@${local}(${decoratorArgs})\n${indent}`,
	})
	return edits
}

function removePropertyFromObject(
	code: string,
	optionsObject: EstreeNode,
	property: EstreeNode,
	totalProperties: number,
): TextEdit | undefined {
	const [objStart, objEnd] = nodeSpan(optionsObject)
	const [start, end] = nodeSpan(property)
	// Preserve comments in trivia. Do not discard comments inside the property itself.
	if (/\/[/*]/.test(code.slice(start, end))) return undefined
	if (totalProperties === 1 && !/\/[/*]/.test(code.slice(objStart, objEnd)))
		return { start: objStart, end: objEnd, text: '' }
	const after = code.slice(end, objEnd)
	const separator = after.match(/^((?:\s|\/\*[\s\S]*?\*\/|\/\/[^\r\n\u2028\u2029]*)*),[ \t]*/u)
	if (separator)
		return {
			start,
			end: end + separator[0].length,
			text: separator[1]!.trim() ? `${separator[1]!.trimStart()} ` : '',
		}
	// The last property may leave a legal trailing comma.
	const before = code.slice(objStart, start).match(/,[ \t]*$/)
	if (before) return { start: start - before[0].length, end, text: '' }
	if (/^(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\r\n\u2028\u2029]*)*\}$/u.test(after))
		return { start, end, text: '' }
	return undefined
}

function insertClassTopMemberEdit(
	code: string,
	classNode: EstreeNode,
	line: string,
): TextEdit | undefined {
	const body = getNodeField(classNode, 'body')
	if (!body) return undefined
	const members = getNodeArrayField(body, 'body')
	if (members.length > 0) {
		const [firstStart] = nodeSpan(members[0]!)
		const indent = lineIndentAt(code, firstStart)
		return { start: firstStart, end: firstStart, text: `${line}\n${indent}` }
	}
	const [classStart] = nodeSpan(classNode)
	const [, bodyEnd] = nodeSpan(body)
	const classIndent = lineIndentAt(code, classStart)
	return {
		start: bodyEnd - 1,
		end: bodyEnd - 1,
		text: `\n${classIndent}\t${line}\n${classIndent}`,
	}
}

function classRoleFor(
	cls: EstreeNode,
	bindings: Readonly<{ marker: EstreeNode | undefined; part: Binding | undefined }>,
): PluginClassRole {
	if (cls.abstract === true) return 'abstract'
	if (bindings.part) return 'part'
	if (bindings.marker) return 'plugin'
	return 'other'
}

const pluginDeclaration = createRule(
	{
		type: 'problem',
		fixable: 'code',
		docs: {
			description:
				'Validate @Plugin registration, PluginPart class boundaries, @Plugin options, and static readonly forkable = true',
		},
		messages: {
			missingMarker: '{{name}} extends {{baseName}}. Add the @Plugin() decorator from {{source}}.',
			abstractMarked: 'abstract class {{name}} must not use @Plugin.',
			abstractPart: 'PluginPart must be concrete; composition does not support Part inheritance.',
			markedPart:
				'PluginPart must not use @Plugin; it is owned by a Plugin and has no graph identity.',
			invalidMarker: '{{reason}}',
			invalidForkable: '{{reason}}',
		},
	},
	['@pluxel/core', 'forkable'],
	(context) => {
		const checkNonTopLevelPart = (node: EstreeNode): void => {
			if (context.module.classSet.has(node)) return
			const { marker, part } = pluginClassBindings(context.program, node, context.ancestors)
			if (!part) return
			if (node.abstract === true) report(context, node, 'abstractPart')
			if (marker) report(context, node, 'markedPart')
		}
		return {
			ClassDeclaration: checkNonTopLevelPart,
			ClassExpression: checkNonTopLevelPart,
			Program(program) {
				if (/\.d\.[cm]?ts$/i.test(context.filename)) return
				const { classes, imports } = context.module
				for (const cls of classes) {
					if (cls.declare) continue
					const className = getStaticPropertyName(cls.id)
					if (!className) continue
					const bindings = pluginClassBindings(program, cls, [])
					const { marker, base, part } = bindings
					const abstractToken = !base && !part ? localAbstractPluginBase(program, cls) : undefined
					const isAbstract = cls.abstract === true

					if (part) {
						if (isAbstract) report(context, cls, 'abstractPart')
						if (marker) report(context, cls, 'markedPart')
					} else if (isAbstract) {
						if (marker) report(context, marker, 'abstractMarked', { name: className })
					} else if (!marker && (base || abstractToken)) {
						const sourceBinding = base ?? abstractToken!.base
						const edits = buildAddPluginDecoratorEdits(
							program,
							context.code,
							cls,
							className,
							sourceBinding,
							imports,
							context.keys,
							abstractToken?.tokenName,
						)
						report(
							context,
							cls,
							'missingMarker',
							{
								name: className,
								baseName: abstractToken ? abstractToken.tokenName : 'BasePlugin',
								source: sourceBinding.source,
							},
							edits ? { edits } : undefined,
						)
					}

					const role = classRoleFor(cls, bindings)
					const markerResult =
						marker && !isAbstract && !part ? validatePluginMarker(className, marker) : undefined
					if (markerResult) {
						for (const issue of markerResult.issues) {
							let edits: readonly TextEdit[] | undefined
							if (
								issue.code === 'legacyForkable' &&
								markerResult.optionsObject &&
								markerResult.legacyForkableProperty?.value === true &&
								findForkableMembers(cls).length === 0
							) {
								const removeEdit = removePropertyFromObject(
									context.code,
									markerResult.optionsObject,
									markerResult.legacyForkableProperty.property,
									markerResult.legacyForkableProperty.totalProperties,
								)
								const insertEdit = insertClassTopMemberEdit(
									context.code,
									cls,
									'static readonly forkable = true',
								)
								if (removeEdit && insertEdit) edits = [removeEdit, insertEdit]
							}
							report(
								context,
								issue.node,
								'invalidMarker',
								{ reason: issue.message },
								edits ? { edits } : undefined,
							)
						}
					}

					if (marker || part || base || participatesInPluginInheritance(program, cls)) {
						const forkableResult = validateForkableContract(cls, className, role)
						for (const issue of forkableResult.issues) {
							let edits: readonly TextEdit[] | undefined
							if (
								issue.code === 'missingReadonly' &&
								forkableResult.issues.length === 1 &&
								forkableResult.member
							) {
								const key = getNodeField(forkableResult.member, 'key')
								if (key) {
									const [keyStart] = nodeSpan(key)
									edits = [{ start: keyStart, end: keyStart, text: 'readonly ' }]
								}
							}
							report(
								context,
								issue.node,
								'invalidForkable',
								{ reason: issue.message },
								edits ? { edits } : undefined,
							)
						}
					}
				}
			},
		}
	},
	importsPluginClasses,
)

const pluginUseContract = createRule(
	{
		type: 'problem',
		docs: {
			description:
				'Require this.$use.config() and this.$use.part() to be statically lowerable instance fields on concrete top-level @Plugin or PluginPart classes',
		},
		messages: {
			configIssue: '{{reason}}',
			partIssue: '{{reason}}',
			partOwner:
				'`this.$use.part(...)` is only available in a concrete @Plugin or PluginPart class.',
			partTopLevel: 'PluginPart owner classes must stay at module top level for semantic lowering.',
			partField:
				'`this.$use.part(...)` must be the complete initializer of a normal, non-static class field.',
			partArgument: '`this.$use.part(...)` requires exactly one PluginPart value identifier.',
		},
	},
	['$use'],
	(context) => ({
		CallExpression(node) {
			if (!dollarUseCall(node, 'part')) return
			const { ancestors, program, module } = context
			const classIndex = ancestors.findLastIndex(
				(ancestor) => ancestor.type === 'ClassDeclaration' || ancestor.type === 'ClassExpression',
			)
			const owner = classIndex === -1 ? undefined : ancestors[classIndex]
			if (owner && module.classSet.has(owner)) return

			const facts = owner && pluginClassBindings(program, owner, ancestors.slice(0, classIndex))
			if (!owner || owner.abstract || owner.declare || (!facts?.marker && !facts?.part)) {
				report(context, node, 'partOwner')
			}
			if (
				classIndex !== -1 &&
				!ancestors
					.slice(0, classIndex)
					.every((ancestor) => ALLOWED_TOP_LEVEL_CLASS_WRAPPERS.has(ancestor.type))
			) {
				report(context, owner ?? node, 'partTopLevel')
			}
			const field = ancestors.at(-1)
			if (
				field?.type !== 'PropertyDefinition' ||
				field.value !== node ||
				field.static === true ||
				field.computed === true ||
				(isNodeLike(field.key) && field.key.type === 'PrivateIdentifier') ||
				!getStaticPropertyName(field.key, false)
			) {
				report(context, node, 'partField')
			}
			const args = getNodeArrayField(node, 'arguments')
			if (args.length !== 1 || !args[0] || args[0].type !== 'Identifier') {
				report(context, node, 'partArgument')
			}
		},
		'Program:exit'(program) {
			for (const issue of context.configIssues) {
				report(context, issue.node, 'configIssue', { reason: issue.message })
			}
			if (!context.code.includes('part') && !context.code.includes('\\')) return
			const localParts = new Set<string>()
			for (const cls of context.module.classes) {
				if (cls.declare || cls.abstract) continue
				const name = getStaticPropertyName(cls.id)
				if (name && pluginClassBindings(program, cls, []).part) localParts.add(name)
			}
			const isLocalPart = (name: string): boolean => localParts.has(name)
			const partOwners: Array<{
				className: string
				isPlugin: boolean
				occurrences: readonly ValidatedPartOccurrence[]
			}> = []
			for (const cls of context.module.classes) {
				if (cls.declare) continue
				const className = getStaticPropertyName(cls.id) ?? '<anonymous>'
				const bindings = pluginClassBindings(program, cls, [])
				const role = classRoleFor(cls, bindings)
				const result = validateClassPartOccurrences(
					cls,
					className,
					role,
					context.module,
					isLocalPart,
				)
				for (const issue of result.issues) {
					report(context, issue.node, 'partIssue', { reason: issue.message })
				}
				if (result.occurrences.length > 0 && className !== '<anonymous>') {
					partOwners.push({
						className,
						isPlugin: role === 'plugin',
						occurrences: result.occurrences,
					})
				}
			}
			for (const cycle of findLocalPartCycles(partOwners, isLocalPart)) {
				report(context, cycle.node, 'partIssue', { reason: cycle.message })
			}
		},
	}),
)

const pluginCallerView = createRule(
	{
		type: 'problem',
		docs: {
			description:
				'Disallow instance #private members, callable instance fields, and declare instance fields in Plugin classes',
		},
		messages: {
			privateBrand: '{{reason}}',
			callableField: '{{reason}}',
			declaredField: '{{reason}}',
		},
	},
	['@pluxel/core'],
	(context) => ({
		Program(program) {
			if (/\.d\.[cm]?ts$/i.test(context.filename)) return
			for (const cls of context.module.classes) {
				if (cls.declare) continue
				if (!participatesInPluginInheritance(program, cls)) continue
				const className = getStaticPropertyName(cls.id) ?? '<anonymous>'
				const issues = validateCallerViewMembers(cls, className, {
					skipDollarUsePrivate: true,
				})
				for (const issue of issues) {
					report(context, issue.node, issue.code, { reason: issue.message })
				}
			}
		},
	}),
	importsPluginClasses,
)

const NODE_PROCESS_SOURCES = new Set(['node:process', 'process'])

const pluginNoProcessExit = createRule(
	{
		type: 'problem',
		docs: { description: 'Disallow process.exit(...) inside Plugin and PluginPart classes' },
		messages: {
			exit: 'Plugins must not call process.exit(...). Throw a lifecycle error and let the host decide process policy.',
		},
	},
	[['@pluxel/core', 'exit']],
	(context) => ({
		CallExpression(node) {
			const callee = unwrapExpression(node.callee)
			if (!callee) return
			const { ancestors, module, program } = context

			let targetIdentifier: string | undefined
			if (callee.type === 'MemberExpression') {
				if (getStaticPropertyName(callee.property, Boolean(callee.computed)) !== 'exit') return
				const object = unwrapExpression(callee.object)
				const objectName = readIdentifier(object)
				if (!objectName) return
				const binding = module.imports.get(objectName)
				if (objectName === 'process') {
					if (
						module.locals.has('process') ||
						(binding && !binding.typeOnly && !NODE_PROCESS_SOURCES.has(binding.source))
					) {
						return
					}
					targetIdentifier = 'process'
				} else if (
					binding &&
					!binding.typeOnly &&
					NODE_PROCESS_SOURCES.has(binding.source) &&
					(binding.namespace || binding.imported === 'default')
				) {
					targetIdentifier = objectName
				} else {
					return
				}
			} else if (callee.type === 'Identifier') {
				const local = readIdentifier(callee)
				const binding = local ? module.imports.get(local) : undefined
				if (
					!local ||
					!binding ||
					binding.typeOnly ||
					binding.namespace ||
					binding.imported !== 'exit' ||
					!NODE_PROCESS_SOURCES.has(binding.source)
				) {
					return
				}
				targetIdentifier = local
			} else {
				return
			}

			for (let index = ancestors.length - 1; index >= 0; index--) {
				const owner = ancestors[index]!
				if (owner.type !== 'ClassDeclaration' && owner.type !== 'ClassExpression') continue
				const { marker, part } = pluginClassBindings(program, owner, ancestors.slice(0, index))
				if (marker || part) {
					if (isModuleBindingVisible(targetIdentifier, ancestors)) report(context, node, 'exit')
					return
				}
			}
		},
	}),
	importsPluginClasses,
)

export const pluginDeclarationRules: Record<
	'plugin-declaration' | 'plugin-use-contract' | 'plugin-caller-view' | 'plugin-no-process-exit',
	SourceLintRule
> = {
	'plugin-declaration': pluginDeclaration,
	'plugin-use-contract': pluginUseContract,
	'plugin-caller-view': pluginCallerView,
	'plugin-no-process-exit': pluginNoProcessExit,
}
