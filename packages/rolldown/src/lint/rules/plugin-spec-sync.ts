import {
	getNodeArrayField,
	getNodeField,
	getStaticPropertyName,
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
import { createRule, report, type AdaptFinding, type SourceLintRule } from '../shared/rule.ts'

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

function readTypeQueryName(node: EstreeNode | null): string | null {
	const unwrapped = unwrapTypeNode(node)
	if (unwrapped?.type !== 'TSTypeQuery' || getNodeField(unwrapped, 'typeArguments')) return null
	return readEntityName(getNodeField(unwrapped, 'exprName'))
}

function unwrapTypeNode(node: EstreeNode | null): EstreeNode | null {
	let current = node
	while (current?.type === 'TSParenthesizedType') {
		current = getNodeField(current, 'typeAnnotation')
	}
	return current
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

function parseSpecType(annotation: EstreeNode): ParsedSpecType {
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

function collectExportedNames(program: EstreeNode): Set<string> {
	const exported = new Set<string>()
	for (const statement of getNodeArrayField(program, 'body')) {
		if (statement.type === 'ExportDefaultDeclaration') {
			const decl = getNodeField(statement, 'declaration')
			const name =
				decl?.type === 'ClassDeclaration'
					? getStaticPropertyName(decl.id)
					: decl
						? readIdentifier(decl)
						: undefined
			if (name) exported.add(name)
		} else if (statement.type === 'ExportNamedDeclaration' && statement.exportKind !== 'type') {
			const decl = getNodeField(statement, 'declaration')
			if (decl?.type === 'ClassDeclaration') {
				const name = getStaticPropertyName(decl.id)
				if (name) exported.add(name)
			}
			if (!getNodeField(statement, 'source')) {
				for (const spec of getNodeArrayField(statement, 'specifiers')) {
					if (spec.exportKind === 'type') continue
					const local = getStaticPropertyName(spec.local)
					if (local) exported.add(local)
				}
			}
		}
	}
	return exported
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

function lineIndentAt(text: string, offset: number): string {
	const lineStart = text.lastIndexOf('\n', Math.max(0, offset - 1)) + 1
	return text.slice(lineStart, offset).match(/^[ \t]*/)?.[0] ?? ''
}

function lineRemovalRange(text: string, start: number, end: number): [number, number] {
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

const pluginSpecSync = createRule(
	{
		type: 'problem',
		fixable: 'code',
		docs: {
			description:
				'Keep type-only declare static readonly $spec synchronized with this.$use.config() and same-file configured this.$use.part() fields',
		},
		messages: {
			abstractSpec: 'Abstract class {{name}} must not declare $spec.',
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
	(context) => ({
		MemberExpression(node) {
			if (isDollarSpecMemberAccess(node) && !isInsideTypeOnlyBranch(context.ancestors)) {
				report(context, node, 'runtimeRead')
			}
		},
		Program(program) {
			if (/\.d\.[cm]?ts$/i.test(context.filename)) return
			const exportedNames = collectExportedNames(program)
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
				const specMembers = findDollarSpecMembers(cls)

				if (isAbstract && specMembers.length > 0) {
					report(context, specMembers[0]!, 'abstractSpec', { name: className })
					continue
				}
				if (!isConcretePlugin && !isConcretePart) {
					if (specMembers.length > 0)
						report(context, specMembers[0]!, 'invalidOwner', { name: className })
					continue
				}
				if (specMembers.length > 1) {
					report(context, specMembers[1]!, 'duplicateSpec', { name: className })
					continue
				}
				const existingMember = specMembers[0]
				if (existingMember) {
					if (
						existingMember.type !== 'PropertyDefinition' ||
						existingMember.declare !== true ||
						getNodeField(existingMember, 'value') !== null
					) {
						report(context, existingMember, 'runtimeSpec', { name: className })
						continue
					}
					if (
						existingMember.static !== true ||
						existingMember.readonly !== true ||
						existingMember.optional === true ||
						existingMember.computed === true ||
						!getNodeField(existingMember, 'typeAnnotation')
					) {
						report(context, existingMember, 'invalidModifier', { name: className })
						continue
					}
				}
				const info: ClassInfo = {
					cls,
					className,
					isConcretePart,
					isExported: exportedNames.has(className),
					existingMember,
					...collectConfigAndParts(cls),
				}
				classesByName.set(className, info)
				candidates.push(info)
			}

			const mountedByExported = new Set<string>()
			const queue = candidates.filter((info) => info.isExported)
			while (queue.length > 0) {
				const current = queue.shift()!
				for (const mounted of current.parts) {
					if (mountedByExported.has(mounted.partName)) continue
					const target = classesByName.get(mounted.partName)
					if (target?.isConcretePart) {
						mountedByExported.add(mounted.partName)
						queue.push(target)
					}
				}
			}

			const partState = (name: string, seen = new Set<string>()): 'yes' | 'no' | 'imported' => {
				if (seen.has(name)) return 'no'
				const target = classesByName.get(name)
				if (!target) return 'imported'
				if (target.configField) return 'yes'
				const next = new Set(seen).add(name)
				let hasImported = false
				for (const mounted of target.parts) {
					const child = partState(mounted.partName, next)
					if (child === 'yes') return 'yes'
					if (child === 'imported') hasImported = true
				}
				return hasImported ? 'imported' : 'no'
			}

			for (const info of candidates) {
				if (info.hasInvalidConfig || info.hasInvalidPart) continue
				const { cls, className, isConcretePart, isExported, existingMember, configField, parts } =
					info
				const requiredParts = parts.filter((item) => partState(item.partName) === 'yes')

				if (!existingMember) {
					const shouldRequire = isExported || (isConcretePart && mountedByExported.has(className))
					if (!shouldRequire || (!configField && requiredParts.length === 0)) continue
					const fix: AdaptFinding | undefined =
						configField && !configField.dottedName
							? undefined
							: (finding, source) => {
									const body = getNodeField(cls, 'body')
									const firstMember = body ? getNodeArrayField(body, 'body')[0] : undefined
									if (!firstMember) return finding
									const firstStart = firstMember.range?.[0] ?? Number(firstMember.start ?? 0)
									const indent = lineIndentAt(source.text, firstStart)
									const specLine = formatDollarSpec(
										configField ? `typeof ${configField.dottedName}` : undefined,
										requiredParts.map(({ fieldName, partName }) => ({
											fieldName,
											typeText: `typeof ${partName}`,
										})),
										false,
									)
									return {
										...finding,
										fix: (fixer) => fixer.insertTextBefore(firstMember, `${specLine}\n${indent}`),
									}
								}
					report(context, configField?.member ?? cls, 'missingSpec', { name: className }, fix)
					continue
				}

				const parsed = parseSpecType(getNodeField(existingMember, 'typeAnnotation')!)
				if (parsed.kind === 'invalid') {
					report(context, existingMember, 'invalidShape', { name: className })
					continue
				}

				const mountedByField = new Map(parts.map((item) => [item.fieldName, item]))
				const desiredParts = parts.filter(
					(item) => partState(item.partName) === 'yes' || parsed.parts.has(item.fieldName),
				)

				if (!configField && desiredParts.length === 0) {
					report(context, existingMember, 'emptySpec', { name: className }, (finding, source) => {
						const start = existingMember.range?.[0] ?? Number(existingMember.start ?? 0)
						const end = existingMember.range?.[1] ?? Number(existingMember.end ?? start)
						const range = lineRemovalRange(source.text, start, end)
						return { ...finding, fix: (fixer) => fixer.removeRange(range) }
					})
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

				const canAutofix =
					!configField ||
					Boolean(parsed.configTypeNode && parsed.configQueryName === null) ||
					configField.dottedName !== null
				const adapt: AdaptFinding | undefined = canAutofix
					? (finding, source) => {
							const semicolon = source.getText(existingMember).trimEnd().endsWith(';')
							const configTypeText = configField
								? parsed.configTypeNode && parsed.configQueryName === null
									? source.getText(parsed.configTypeNode)
									: `typeof ${configField.dottedName}`
								: undefined
							const partEntries = desiredParts.map(({ fieldName, partName }) => {
								const existing = parsed.parts.get(fieldName)
								return {
									fieldName,
									typeText:
										existing && existing.partQueryName === null
											? source.getText(existing.typeNode)
											: `typeof ${partName}`,
								}
							})
							const replacement = formatDollarSpec(configTypeText, partEntries, semicolon)
							return {
								...finding,
								fix: (fixer) => fixer.replaceText(existingMember, replacement),
							}
						}
					: undefined
				report(context, existingMember, 'outOfSync', { name: className }, adapt)
			}
		},
	}),
)

export const pluginSpecSyncRules: Record<'plugin-spec-sync', SourceLintRule> = {
	'plugin-spec-sync': pluginSpecSync,
}
