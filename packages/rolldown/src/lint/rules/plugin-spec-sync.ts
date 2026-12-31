import {
	getNodeArrayField,
	getNodeField,
	getStaticPropertyName,
	nodeSpan,
	readIdentifier,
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

type MountedPart = Readonly<{ fieldName: string; partName: string }>
type ConfigFieldInfo = Readonly<{ member: EstreeNode; arg: EstreeNode; dottedName: string | null }>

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

type SpecReference = Readonly<{ node: EstreeNode; name: string | null }>
type ParsedSpecType = Readonly<{
	config: SpecReference | undefined
	hasParts: boolean
	parts: ReadonlyMap<string, SpecReference>
}>

const inlineConfigMessage =
	'passes an inline expression to `this.$use.config()`. Bind the schema to a named constant with any explicit type annotation on that constant so `$spec` can reference it with `typeof`.'

function unwrapPreservingType(node: EstreeNode | null): EstreeNode | null {
	let current = node
	while (
		current &&
		(current.type === 'ParenthesizedExpression' || current.type === 'TSSatisfiesExpression')
	) {
		current = getNodeField(current, 'expression')
	}
	return current
}

function staticDottedExpression(node: EstreeNode | null): string | null {
	const unwrapped = unwrapPreservingType(node)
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

function specProperties(literal: EstreeNode): Map<string, EstreeNode> | undefined {
	const properties = new Map<string, EstreeNode>()
	for (const member of getNodeArrayField(literal, 'members')) {
		// Optional entries disappear from the host's required-key projection.
		if (member.type !== 'TSPropertySignature' || member.computed || member.optional)
			return undefined
		const key = getStaticPropertyName(member.key, false)
		const annotation = getNodeField(member, 'typeAnnotation')
		const type = annotation && unwrapTypeNode(getNodeField(annotation, 'typeAnnotation'))
		if (!key || !type || properties.has(key)) return undefined
		properties.set(key, type)
	}
	return properties
}

function parseDollarSpecType(annotation: EstreeNode): ParsedSpecType | undefined {
	const raw = unwrapTypeNode(getNodeField(annotation, 'typeAnnotation'))
	if (!raw) return undefined
	const literal = unwrapReadonlyTypeLiteral(raw)
	const parts = new Map<string, SpecReference>()
	if (!literal) {
		return { config: { node: raw, name: readTypeQueryName(raw) }, hasParts: false, parts }
	}
	const fields = specProperties(literal)
	if (!fields) return undefined
	if (fields.has('~standard')) {
		return { config: { node: raw, name: null }, hasParts: false, parts }
	}
	for (const key of fields.keys()) {
		if (key !== 'config' && key !== 'parts') return undefined
	}
	const config = fields.get('config')
	const mounts = fields.get('parts')
	if (mounts) {
		const partLiteral = unwrapReadonlyTypeLiteral(mounts)
		const entries = partLiteral && specProperties(partLiteral)
		if (!entries) return undefined
		for (const [field, node] of entries) parts.set(field, { node, name: readTypeQueryName(node) })
	}
	return {
		config: config && { node: config, name: readTypeQueryName(config) },
		hasParts: Boolean(mounts),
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
			configField = { member, arg, dottedName: staticDottedExpression(arg) }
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
			parts.push({ fieldName, partName })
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
	existing?: { member: EstreeNode; parsed: ParsedSpecType },
): TextEdit | undefined {
	// Both the source and package fixer replace the whole declaration. Never drop a
	// handwritten type, even if its field has been removed or another entry is stale.
	if (configField && !configField.dottedName) return undefined
	if (existing) {
		if (existing.parsed.config?.name === null) return undefined
		for (const entry of existing.parsed.parts.values()) {
			if (entry.name === null) return undefined
		}
		if (!configField && parts.length === 0) {
			const [start, end] = lineRemovalRange(code, ...nodeSpan(existing.member))
			return { start, end, text: '' }
		}
	}
	const configType = configField ? `typeof ${configField.dottedName}` : undefined
	const entries = parts.map(({ fieldName, partName }) => ({
		fieldName,
		typeText: `typeof ${partName}`,
	}))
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
	if (member && !parsed) return undefined
	const existing = member && parsed ? { member, parsed } : undefined
	const missing = requiredPartFields.filter((name) => !existing?.parsed.parts.has(name))
	if (missing.length === 0) return undefined
	if (configField && !configField.dottedName) {
		const [start, end] = nodeSpan(configField.arg)
		return {
			message: `${className} ${inlineConfigMessage}`,
			start,
			end,
		}
	}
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
				'Keep type-only declare static readonly $spec synchronized with this.$use.config() and same-file configured this.$use.part() fields using typeof references',
		},
		messages: {
			abstractSpec: 'abstract class {{name}} must not declare $spec.',
			invalidOwner: '{{name}} declares $spec but is not a concrete @Plugin or PluginPart class.',
			duplicateSpec: '{{name}} must declare $spec at most once.',
			runtimeSpec:
				'{{name}}.$spec must be type-only (`declare static readonly $spec: ...`), not a runtime property.',
			invalidModifier:
				'{{name}}.$spec must use `declare static readonly $spec: ...` with public visibility.',
			invalidShape:
				'{{name}}.$spec must be `typeof <Schema>` or `{ readonly config: typeof <Schema>; readonly parts: { ... } }` (omit unused keys). Fix manually.',
			inlineConfigSchema: `{{name}} ${inlineConfigMessage}`,
			nonTypeofConfigSpec:
				'{{name}}.$spec must reference `this.$use.config({{expected}})` via `typeof {{expected}}` instead of a handwritten type. Put any explicit schema type annotation on `{{expected}}` so TypeScript checks the assignment.',
			nonTypeofPartSpec:
				'{{name}}.$spec.parts.{{field}} must reference `this.$use.part({{expected}})` via `typeof {{expected}}` instead of a handwritten type.',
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

					if (
						!existingMember &&
						(!reachable.has(className) || (!configField && requiredParts.length === 0))
					)
						continue
					if (configField && !configField.dottedName) {
						report(context, configField.arg, 'inlineConfigSchema', { name: className })
						continue
					}
					if (!existingMember) {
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
					if (!parsed) {
						report(context, existingMember, 'invalidShape', { name: className })
						continue
					}

					const mountedByField = new Map(parts.map((item) => [item.fieldName, item]))
					const desiredParts = parts.filter(
						(item) => configured.has(item.partName) || parsed.parts.has(item.fieldName),
					)
					let reportedManualIssue = false
					if (configField?.dottedName && parsed.config?.name === null) {
						report(context, parsed.config.node, 'nonTypeofConfigSpec', {
							name: className,
							expected: configField.dottedName,
						})
						reportedManualIssue = true
					}
					for (const [field, entry] of parsed.parts) {
						if (entry.name !== null) continue
						const mounted = mountedByField.get(field)
						if (!mounted) continue
						report(context, entry.node, 'nonTypeofPartSpec', {
							name: className,
							field,
							expected: mounted.partName,
						})
						reportedManualIssue = true
					}
					if (reportedManualIssue) continue

					const empty = !configField && desiredParts.length === 0
					const needsConfigSync = parsed.config?.name !== configField?.dottedName
					const needsPartsSync =
						(parsed.hasParts && parsed.parts.size === 0) ||
						parsed.parts.size !== desiredParts.length ||
						desiredParts.some(
							({ fieldName, partName }) => parsed.parts.get(fieldName)?.name !== partName,
						)
					if (!empty && !needsConfigSync && !needsPartsSync) continue

					const edit = specEdit(context.code, cls, configField, desiredParts, {
						member: existingMember,
						parsed,
					})
					report(
						context,
						existingMember,
						empty ? 'emptySpec' : 'outOfSync',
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
