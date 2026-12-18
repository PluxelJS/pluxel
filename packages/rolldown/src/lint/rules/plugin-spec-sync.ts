import {
	getNodeArrayField,
	getNodeField,
	getStaticPropertyName,
	nodeSpan,
	readIdentifier,
	unwrapExpression,
	type EstreeNode,
} from '../../compiler/ast.ts'
import { configUse, partUse } from '../../compiler/config-declarations.ts'
import {
	findDollarSpecMembers,
	isDollarSpecMemberAccess,
	isInsideTypeOnlyBranch,
	pluginClassBindings,
} from '../../compiler/plugin-ast.ts'
import { validateDollarSpecMember, type PluginClassRole } from '../../compiler/plugin-contracts.ts'
import {
	createRule,
	report,
	lineIndentAt,
	type SourceLintRule,
	type TextEdit,
} from '../shared/rule.ts'

type MountedPart = Readonly<{ fieldName: string; partName: string; member: EstreeNode }>
type ConfigFieldInfo = Readonly<{ member: EstreeNode; dottedName: string | null }>

type ClassInfo = Readonly<{
	cls: EstreeNode
	className: string
	isConcretePart: boolean
	isExported: boolean
	existingMember: EstreeNode | undefined
	configField: ConfigFieldInfo | undefined
	hasInvalidConfig: boolean
	parts: readonly MountedPart[]
	hasInvalidPart: boolean
}>

type ParsedSpecType =
	| Readonly<{ kind: 'invalid' }>
	| Readonly<{
			kind: 'shorthand'
			configTypeNode: EstreeNode
			configQueryName: string | null
			hasParts: false
			parts: ReadonlyMap<string, Readonly<{ partQueryName: string | null; typeNode: EstreeNode }>>
	  }>
	| Readonly<{
			kind: 'object'
			configTypeNode: EstreeNode | undefined
			configQueryName: string | null
			hasParts: boolean
			parts: ReadonlyMap<string, Readonly<{ partQueryName: string | null; typeNode: EstreeNode }>>
	  }>

function staticDottedExpression(node: EstreeNode | null): string | null {
	if (!node) return null
	const unwrapped = unwrapExpression(node)
	if (!unwrapped) return null
	if (unwrapped.type === 'Identifier' && typeof unwrapped.name === 'string') return unwrapped.name
	if (unwrapped.type === 'MemberExpression' && unwrapped.computed !== true && !unwrapped.optional) {
		const left = staticDottedExpression(getNodeField(unwrapped, 'object'))
		const right = readIdentifier(unwrapped.property)
		return left && right ? `${left}.${right}` : null
	}
	return null
}

function readEntityName(node: EstreeNode | null): string | null {
	if (!node) return null
	if (node.type === 'Identifier' && typeof node.name === 'string') return node.name
	if (node.type === 'TSQualifiedName') {
		const left = readEntityName(getNodeField(node, 'left'))
		const right = readIdentifier(node.right)
		return left && right ? `${left}.${right}` : null
	}
	return null
}

function unwrapTypeNode(node: EstreeNode | null): EstreeNode | null {
	let current = node
	while (current?.type === 'TSParenthesizedType') {
		current = getNodeField(current, 'typeAnnotation')
	}
	return current
}

function readTypeQueryName(node: EstreeNode | null): string | null {
	const unwrapped = unwrapTypeNode(node)
	if (unwrapped?.type !== 'TSTypeQuery' || getNodeField(unwrapped, 'typeArguments')) return null
	return readEntityName(getNodeField(unwrapped, 'exprName'))
}

function unwrapReadonlyTypeLiteral(node: EstreeNode | null): EstreeNode | null {
	const unwrapped = unwrapTypeNode(node)
	if (!unwrapped) return null
	if (unwrapped.type === 'TSTypeLiteral') return unwrapped
	if (unwrapped.type === 'TSTypeReference' && readIdentifier(unwrapped.typeName) === 'Readonly') {
		const typeArgs = getNodeField(unwrapped, 'typeArguments')
		const params = typeArgs ? getNodeArrayField(typeArgs, 'params') : []
		if (params.length === 1) {
			const inner = unwrapTypeNode(params[0]!)
			if (inner?.type === 'TSTypeLiteral') return inner
		}
	}
	return null
}

function parseDollarSpecType(annotation: EstreeNode): ParsedSpecType {
	const raw = unwrapTypeNode(getNodeField(annotation, 'typeAnnotation'))
	if (!raw) return { kind: 'invalid' }
	const literal = unwrapReadonlyTypeLiteral(raw)
	if (!literal) {
		return {
			kind: 'shorthand',
			configTypeNode: raw,
			configQueryName: readTypeQueryName(raw),
			hasParts: false,
			parts: new Map(),
		}
	}
	const members = getNodeArrayField(literal, 'members')
	if (
		members.some(
			(member) =>
				member.type === 'TSPropertySignature' &&
				!member.computed &&
				getStaticPropertyName(member.key, false) === '~standard',
		)
	) {
		return {
			kind: 'shorthand',
			configTypeNode: raw,
			configQueryName: null,
			hasParts: false,
			parts: new Map(),
		}
	}
	const seen = new Set<string>()
	let configTypeNode: EstreeNode | undefined
	let hasParts = false
	const parts = new Map<string, Readonly<{ partQueryName: string | null; typeNode: EstreeNode }>>()
	for (const member of members) {
		if (member.type !== 'TSPropertySignature' || member.computed === true)
			return { kind: 'invalid' }
		const key = getStaticPropertyName(member.key, false)
		if (!key || seen.has(key) || (key !== 'config' && key !== 'parts')) return { kind: 'invalid' }
		seen.add(key)
		const propAnn = getNodeField(member, 'typeAnnotation')
		const propType = propAnn ? unwrapTypeNode(getNodeField(propAnn, 'typeAnnotation')) : null
		if (!propType) return { kind: 'invalid' }
		if (key === 'config') {
			configTypeNode = propType
		} else {
			hasParts = true
			const partsLiteral = unwrapReadonlyTypeLiteral(propType)
			if (!partsLiteral) return { kind: 'invalid' }
			for (const partMember of getNodeArrayField(partsLiteral, 'members')) {
				if (partMember.type !== 'TSPropertySignature' || partMember.computed === true)
					return { kind: 'invalid' }
				const field = getStaticPropertyName(partMember.key, false)
				const partAnn = getNodeField(partMember, 'typeAnnotation')
				const partType = partAnn ? unwrapTypeNode(getNodeField(partAnn, 'typeAnnotation')) : null
				if (!field || !partType || parts.has(field)) return { kind: 'invalid' }
				parts.set(field, { partQueryName: readTypeQueryName(partType), typeNode: partType })
			}
		}
	}
	return {
		kind: 'object',
		configTypeNode,
		configQueryName: configTypeNode ? readTypeQueryName(configTypeNode) : null,
		hasParts,
		parts,
	}
}

function collectConfigAndParts(
	cls: EstreeNode,
): Pick<ClassInfo, 'configField' | 'hasInvalidConfig' | 'parts' | 'hasInvalidPart'> {
	const body = getNodeField(cls, 'body')
	if (!body)
		return { configField: undefined, hasInvalidConfig: false, parts: [], hasInvalidPart: false }
	let configField: ConfigFieldInfo | undefined
	let configCount = 0
	let hasInvalidConfig = false
	const parts: MountedPart[] = []
	let hasInvalidPart = false
	for (const member of getNodeArrayField(body, 'body')) {
		if (member.type !== 'PropertyDefinition') continue
		const cCall = configUse(member.value)
		if (cCall) {
			configCount++
			const args = getNodeArrayField(cCall, 'arguments')
			const arg = args[0]
			if (
				member.static ||
				args.length !== 1 ||
				!arg ||
				arg.type === 'SpreadElement' ||
				getNodeField(member, 'key')?.type === 'PrivateIdentifier' ||
				!getStaticPropertyName(member.key, Boolean(member.computed))
			) {
				hasInvalidConfig = true
				continue
			}
			configField = { member, dottedName: staticDottedExpression(arg) }
			continue
		}
		const pCall = partUse(member.value)
		if (pCall) {
			const args = getNodeArrayField(pCall, 'arguments')
			const fieldName =
				!member.static &&
				!member.computed &&
				getNodeField(member, 'key')?.type !== 'PrivateIdentifier'
					? getStaticPropertyName(member.key, false)
					: null
			const partName = args.length === 1 ? readIdentifier(args[0]) : undefined
			if (!fieldName || !partName) {
				hasInvalidPart = true
				continue
			}
			parts.push({ fieldName, partName, member })
		}
	}
	if (configCount > 1) hasInvalidConfig = true
	return { configField, hasInvalidConfig, parts, hasInvalidPart }
}

function formatPropertyKey(name: string): string {
	return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name) ? name : JSON.stringify(name)
}

function formatDollarSpec(
	configTypeText: string | undefined,
	parts: readonly Readonly<{ fieldName: string; typeText: string }>[],
	semicolon: boolean,
): string {
	const semi = semicolon ? ';' : ''
	if (configTypeText && parts.length === 0) {
		return `declare static readonly $spec: ${configTypeText}${semi}`
	}
	const entries: string[] = []
	if (configTypeText) entries.push(`readonly config: ${configTypeText}`)
	if (parts.length > 0) {
		const partEntries = parts
			.map(({ fieldName, typeText }) => `readonly ${formatPropertyKey(fieldName)}: ${typeText}`)
			.join('; ')
		entries.push(`readonly parts: { ${partEntries} }`)
	}
	return `declare static readonly $spec: { ${entries.join('; ')} }${semi}`
}

function lineRemovalRange(text: string, start: number, end: number): readonly [number, number] {
	let removeStart = start
	let removeEnd = end
	const lineStart = text.lastIndexOf('\n', Math.max(0, start - 1)) + 1
	if (/^[ \t]*$/.test(text.slice(lineStart, start))) removeStart = lineStart
	while (removeEnd < text.length && (text[removeEnd] === ' ' || text[removeEnd] === '\t'))
		removeEnd++
	if (text[removeEnd] === '\r' && text[removeEnd + 1] === '\n') removeEnd += 2
	else if (text[removeEnd] === '\n') removeEnd += 1
	return [removeStart, removeEnd]
}

function sliceNode(code: string, node: EstreeNode): string {
	const [start, end] = nodeSpan(node)
	return code.slice(start, end)
}

/** Local classes and resolved package owners differ only in the identity used for a mount. */
export function analyzePartGraph(
	children: ReadonlyMap<string, readonly string[]>,
	roots: Iterable<string>,
	directConfig: Iterable<string>,
): { reachable: ReadonlySet<string>; configured: ReadonlySet<string> } {
	const parents = new Map<string, string[]>()
	for (const [owner, parts] of children) {
		for (const part of parts) {
			const list = parents.get(part)
			if (list) list.push(owner)
			else parents.set(part, [owner])
		}
	}
	// Set iteration includes newly added nodes. Each owner is expanded at most once per direction.
	const reachable = new Set(roots)
	for (const owner of reachable) for (const part of children.get(owner) ?? []) reachable.add(part)
	const configured = new Set(directConfig)
	for (const part of configured) for (const owner of parents.get(part) ?? []) configured.add(owner)
	return { reachable, configured }
}

function specEdit(
	code: string,
	cls: EstreeNode,
	configField: ConfigFieldInfo | undefined,
	parts: readonly MountedPart[],
	existing?: { member: EstreeNode; parsed: Exclude<ParsedSpecType, { kind: 'invalid' }> },
): TextEdit | undefined {
	const parsed = existing?.parsed
	let configType: string | undefined
	if (configField) {
		if (parsed?.configTypeNode && parsed.configQueryName === null)
			configType = sliceNode(code, parsed.configTypeNode)
		else if (configField.dottedName) configType = `typeof ${configField.dottedName}`
		else return undefined
	}
	const entries = parts.map(({ fieldName, partName }) => {
		const entry = parsed?.parts.get(fieldName)
		return {
			fieldName,
			typeText:
				entry?.partQueryName === null ? sliceNode(code, entry.typeNode) : `typeof ${partName}`,
		}
	})
	if (existing) {
		const [start, end] = nodeSpan(existing.member)
		const semicolon = code.slice(start, end).trimEnd().endsWith(';')
		return { start, end, text: formatDollarSpec(configType, entries, semicolon) }
	}
	const body = getNodeField(cls, 'body')
	const first = body && getNodeArrayField(body, 'body')[0]
	if (!first) return undefined
	const [start] = nodeSpan(first)
	const spec = formatDollarSpec(configType, entries, false)
	return { start, end: start, text: `${spec}\n${lineIndentAt(code, start)}` }
}

/** Only a package scan can prove which imported Parts contribute configuration. */
export function checkCrossFilePartSpec(options: {
	code: string
	classNode: EstreeNode
	className: string
	requiredPartFields: readonly string[]
}): Readonly<{ message: string; start: number; end: number; edit?: TextEdit }> | undefined {
	const { code, classNode, className, requiredPartFields } = options
	const { configField, hasInvalidConfig, parts, hasInvalidPart } = collectConfigAndParts(classNode)
	if (hasInvalidConfig || hasInvalidPart) return undefined
	const member = findDollarSpecMembers(classNode)[0]
	const annotation = member && getNodeField(member, 'typeAnnotation')
	const parsed = annotation && parseDollarSpecType(annotation)
	if (parsed?.kind === 'invalid' || (member && !parsed)) return undefined
	const existing = member && parsed ? { member, parsed } : undefined
	const missing = requiredPartFields.filter((name) => !existing?.parsed.parts.has(name))
	if (missing.length === 0) return undefined
	const required = new Set(requiredPartFields)
	const desired = parts.filter(
		({ fieldName }) => required.has(fieldName) || existing?.parsed.parts.has(fieldName),
	)
	const [start, end] = nodeSpan(member ?? configField?.member ?? classNode)
	return {
		message: member
			? `${className}.$spec is missing configured PluginPart fields: ${missing.join(', ')}.`
			: `${className} mounts configured PluginParts (${missing.join(', ')}) and must declare \`declare static readonly $spec: ...\`.`,
		start,
		end,
		edit: specEdit(code, classNode, configField, desired, existing),
	}
}

const pluginSpecSync = createRule(
	{
		type: 'problem',
		fixable: 'code',
		docs: {
			description:
				'Keep type-only declare static readonly $spec synchronized with this.$use.config() and same-file configured this.$use.part() fields',
		},
		messages: {
			abstractSpec: 'abstract class {{name}} must not declare $spec.',
			invalidOwner: '{{name}} declares $spec but is not a concrete @Plugin or PluginPart class.',
			duplicateSpec: '{{name}} must declare $spec at most once.',
			runtimeSpec:
				'{{name}}.$spec must be type-only (`declare static readonly $spec: ...`), not a runtime property.',
			invalidModifier: '{{name}}.$spec must use `declare static readonly $spec: ...`.',
			invalidShape:
				'{{name}}.$spec must be a schema type or `{ readonly config?: ...; readonly parts?: { ... } }`. Fix manually.',
			missingSpec:
				'{{name}} uses configuration or configured PluginParts and must declare `declare static readonly $spec: ...`.',
			outOfSync:
				'{{name}}.$spec is out of sync with this.$use.config() / this.$use.part() declarations.',
			emptySpec: '{{name}} declares an empty $spec without config or mounted parts; remove it.',
			runtimeRead:
				'$spec is type-only (`declare static readonly $spec`) and must not be accessed at runtime.',
		},
	},
	['$spec', '$use'],
	(context) => {
		const checkNonTopLevelSpec = (node: EstreeNode): void => {
			if (context.module.classSet.has(node) || node.declare) return
			const members = findDollarSpecMembers(node)
			if (members.length > 0) {
				const name = getStaticPropertyName(node.id) ?? '<anonymous>'
				report(context, members[0]!, 'invalidOwner', { name })
			}
		}
		return {
			ClassDeclaration: checkNonTopLevelSpec,
			ClassExpression: checkNonTopLevelSpec,
			MemberExpression(node) {
				if (isDollarSpecMemberAccess(node) && !isInsideTypeOnlyBranch(context.ancestors)) {
					report(context, node, 'runtimeRead')
				}
			},
			Program(program) {
				if (/\.d\.[cm]?ts$/i.test(context.filename)) return
				const exportedNames = context.module.exportedLocals
				const classesByName = new Map<string, ClassInfo>()
				const candidates: ClassInfo[] = []

				for (const cls of context.module.classes) {
					if (cls.declare) continue
					const className = getStaticPropertyName(cls.id)
					if (!className) continue
					const { marker, part } = pluginClassBindings(program, cls, [])
					const isAbstract = cls.abstract === true
					const isConcretePlugin = Boolean(marker && !isAbstract && !part)
					const isConcretePart = Boolean(part && !isAbstract && !marker)
					const role: PluginClassRole = isAbstract
						? 'abstract'
						: isConcretePart
							? 'part'
							: isConcretePlugin
								? 'plugin'
								: 'other'
					const validated = validateDollarSpecMember(cls, className, role)
					if (validated.issues.length > 0) {
						const issue = validated.issues[0]!
						report(context, issue.node, issue.code, { name: className })
						continue
					}
					if (!isConcretePlugin && !isConcretePart) continue
					const info: ClassInfo = {
						cls,
						className,
						isConcretePart,
						isExported: exportedNames.has(className),
						existingMember: validated.member,
						...collectConfigAndParts(cls),
					}
					classesByName.set(className, info)
					candidates.push(info)
				}

				const { reachable, configured } = analyzePartGraph(
					new Map(
						candidates.map((info) => [
							info.className,
							info.parts
								.map((part) => part.partName)
								.filter((name) => classesByName.get(name)?.isConcretePart),
						]),
					),
					candidates.filter((info) => info.isExported).map((info) => info.className),
					candidates.filter((info) => info.configField).map((info) => info.className),
				)

				for (const info of candidates) {
					if (info.hasInvalidConfig || info.hasInvalidPart) continue
					const { cls, className, existingMember, configField, parts } = info
					const requiredParts = parts.filter((item) => configured.has(item.partName))

					if (!existingMember) {
						if (!reachable.has(className) || (!configField && requiredParts.length === 0)) continue
						const edit = specEdit(context.code, cls, configField, requiredParts)
						report(
							context,
							configField?.member ?? cls,
							'missingSpec',
							{ name: className },
							edit ? { edits: [edit] } : undefined,
						)
						continue
					}

					const parsed = parseDollarSpecType(getNodeField(existingMember, 'typeAnnotation')!)
					if (parsed.kind === 'invalid') {
						report(context, existingMember, 'invalidShape', { name: className })
						continue
					}

					const mountedByField = new Map(parts.map((item) => [item.fieldName, item]))
					const desiredParts = parts.filter(
						(item) => configured.has(item.partName) || parsed.parts.has(item.fieldName),
					)

					if (!configField && desiredParts.length === 0) {
						const [start, end] = nodeSpan(existingMember)
						const [removeStart, removeEnd] = lineRemovalRange(context.code, start, end)
						report(
							context,
							existingMember,
							'emptySpec',
							{ name: className },
							{ edits: [{ start: removeStart, end: removeEnd, text: '' }] },
						)
						continue
					}

					const needsConfigSync = configField
						? !parsed.configTypeNode ||
							(parsed.configQueryName !== null &&
								configField.dottedName !== null &&
								parsed.configQueryName !== configField.dottedName)
						: Boolean(parsed.configTypeNode)

					let needsPartsSync =
						requiredParts.some(({ fieldName }) => !parsed.parts.has(fieldName)) ||
						(parsed.hasParts && parsed.parts.size === 0)
					if (!needsPartsSync) {
						for (const [field, entry] of parsed.parts) {
							const mounted = mountedByField.get(field)
							if (
								!mounted ||
								(entry.partQueryName !== null && entry.partQueryName !== mounted.partName)
							) {
								needsPartsSync = true
								break
							}
						}
					}

					if (!needsConfigSync && !needsPartsSync) continue

					const edit = specEdit(context.code, cls, configField, desiredParts, {
						member: existingMember,
						parsed,
					})
					report(
						context,
						existingMember,
						'outOfSync',
						{ name: className },
						edit ? { edits: [edit] } : undefined,
					)
				}
			},
		}
	},
)

export const pluginSpecSyncRules: Record<'plugin-spec-sync', SourceLintRule> = {
	'plugin-spec-sync': pluginSpecSync,
}
