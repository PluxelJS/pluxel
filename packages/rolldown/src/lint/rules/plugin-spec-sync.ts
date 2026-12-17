import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import {
	getNodeArrayField,
	getNodeField,
	getStaticPropertyName,
	parseSource,
	readIdentifier,
	unwrapExpression,
	type EstreeNode,
} from '../../compiler/ast.ts'
import { configUse, partUse } from '../../compiler/config-declarations.ts'
import {
	findPluxelSpecMembers,
	indexModule,
	inspectPluxelSpecInitializer,
	isLiteralTrue,
	matchPluxelSpecMemberAccess,
	pluginClassBindings,
	pluginDeclarationPackages,
	type Binding,
} from '../../compiler/plugin-ast.ts'
import { createRule, report, type AdaptFinding, type SourceLintRule } from '../shared/rule.ts'
import type { OxFix, OxRuleContext } from '../types.ts'

type Source = OxRuleContext['sourceCode']
type PartConfigState = 'yes' | 'no' | 'unknown'

type MountedPart = Readonly<{
	fieldName: string
	partName: string
	member: EstreeNode
	state: PartConfigState
}>

type ConfigFieldInfo = Readonly<{
	member: EstreeNode
	schemaArg: EstreeNode
	unwrappedSchema: EstreeNode
	isSelfSpecAccess: boolean
	isInline: boolean
}>

type ParsedExistingSpec = Readonly<{
	member: EstreeNode
	specKeyText: string
	hasStatic: boolean
	hasReadonly: boolean
	hasAsConst: boolean
	forkable: boolean
	configExpr: EstreeNode | undefined
	hasPartsProp: boolean
	parts: ReadonlyMap<string, string>
}>

type LocalModuleCache = Map<string, EstreeNode | null>

const LOCAL_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.mjs', '.cjs']

function resolveLocalSourceFile(specifier: string, importer: string): string | undefined {
	if (!isAbsolute(importer) || !specifier.startsWith('.')) return undefined
	const base = resolve(dirname(importer), specifier)
	const stem = base.replace(/\.[cm]?js$/, '')
	const candidates = [
		base,
		...LOCAL_EXTENSIONS.map((ext) => `${stem}${ext}`),
		...LOCAL_EXTENSIONS.map((ext) => join(base, `index${ext}`)),
	]
	for (const candidate of candidates) {
		try {
			if (existsSync(candidate) && statSync(candidate).isFile()) return candidate
		} catch {
			// Ignore unreadable candidates.
		}
	}
	return undefined
}

function loadLocalProgram(filePath: string, cache: LocalModuleCache): EstreeNode | null {
	if (cache.has(filePath)) return cache.get(filePath)!
	try {
		const code = readFileSync(filePath, 'utf8')
		const { program } = parseSource(code, filePath)
		const node = (program as unknown as EstreeNode) ?? null
		cache.set(filePath, node)
		return node
	} catch {
		cache.set(filePath, null)
		return null
	}
}

function findExportedClass(
	program: EstreeNode,
	filename: string,
	exportName: string,
	cache: LocalModuleCache,
	seen: Set<string>,
): { program: EstreeNode; filename: string; classNode: EstreeNode } | undefined {
	const key = `${filename}#export:${exportName}`
	if (seen.has(key)) return undefined
	seen.add(key)

	const { classes, imports } = indexModule(program)
	const classByName = new Map<string, EstreeNode>()
	for (const cls of classes) {
		const name = getStaticPropertyName(cls.id)
		if (name) classByName.set(name, cls)
	}

	for (const statement of getNodeArrayField(program, 'body')) {
		if (statement.type === 'ExportDefaultDeclaration' && exportName === 'default') {
			const decl = getNodeField(statement, 'declaration')
			if (decl?.type === 'ClassDeclaration') {
				return { program, filename, classNode: decl }
			}
			const local = decl ? readIdentifier(decl) : undefined
			if (local) {
				const cls = classByName.get(local)
				if (cls) return { program, filename, classNode: cls }
			}
		}
		if (statement.type !== 'ExportNamedDeclaration' || statement.exportKind === 'type') continue
		const decl = getNodeField(statement, 'declaration')
		if (decl?.type === 'ClassDeclaration' && getStaticPropertyName(decl.id) === exportName) {
			return { program, filename, classNode: decl }
		}
		const source = getNodeField(statement, 'source')?.value
		for (const spec of getNodeArrayField(statement, 'specifiers')) {
			if (spec.exportKind === 'type') continue
			if (getStaticPropertyName(spec.exported) !== exportName) continue
			const local = getStaticPropertyName(spec.local)
			if (!local) continue
			if (typeof source === 'string') {
				const nextFile = resolveLocalSourceFile(source, filename)
				const nextProgram = nextFile ? loadLocalProgram(nextFile, cache) : null
				if (nextFile && nextProgram) {
					return findExportedClass(nextProgram, nextFile, local, cache, seen)
				}
				return undefined
			}
			const cls = classByName.get(local)
			if (cls) return { program, filename, classNode: cls }
			const imported = imports.get(local)
			if (imported && !imported.typeOnly && !imported.namespace && imported.imported) {
				const nextFile = resolveLocalSourceFile(imported.source, filename)
				const nextProgram = nextFile ? loadLocalProgram(nextFile, cache) : null
				if (nextFile && nextProgram) {
					return findExportedClass(nextProgram, nextFile, imported.imported, cache, seen)
				}
			}
			return undefined
		}
	}
	for (const statement of getNodeArrayField(program, 'body')) {
		if (statement.type !== 'ExportAllDeclaration' || statement.exportKind === 'type') continue
		if (statement.exported != null) continue
		const source = getNodeField(statement, 'source')?.value
		if (typeof source !== 'string') continue
		const nextFile = resolveLocalSourceFile(source, filename)
		const nextProgram = nextFile ? loadLocalProgram(nextFile, cache) : null
		if (!nextFile || !nextProgram) continue
		const found = findExportedClass(nextProgram, nextFile, exportName, cache, seen)
		if (found) return found
	}
	return undefined
}

function resolvePartConfigState(
	partName: string,
	program: EstreeNode,
	filename: string,
	cache: LocalModuleCache,
	visited: ReadonlySet<string>,
): PartConfigState {
	const key = `${filename}#part:${partName}`
	if (visited.has(key)) return 'unknown'
	const nextVisited = new Set(visited).add(key)

	const { classes, imports } = indexModule(program)
	let targetProgram = program
	let targetFilename = filename
	let targetClass = classes.find((cls) => getStaticPropertyName(cls.id) === partName)

	if (!targetClass) {
		const binding = imports.get(partName)
		if (!binding || binding.typeOnly || binding.namespace || !binding.imported) return 'unknown'
		const nextFile = resolveLocalSourceFile(binding.source, filename)
		if (!nextFile) return 'unknown'
		const nextProgram = loadLocalProgram(nextFile, cache)
		if (!nextProgram) return 'unknown'
		const resolved = findExportedClass(nextProgram, nextFile, binding.imported, cache, new Set())
		if (!resolved) return 'unknown'
		targetProgram = resolved.program
		targetFilename = resolved.filename
		targetClass = resolved.classNode
	}

	const body = getNodeField(targetClass, 'body')
	if (!body) return 'no'

	const nestedParts: string[] = []
	for (const member of getNodeArrayField(body, 'body')) {
		if (member.type !== 'PropertyDefinition' || member.static) continue
		if (configUse(member.value)) return 'yes'
		const pCall = partUse(member.value)
		if (pCall) {
			const args = getNodeArrayField(pCall, 'arguments')
			const childName = args.length === 1 ? readIdentifier(args[0]) : undefined
			if (!childName) return 'unknown'
			nestedParts.push(childName)
		}
	}

	let hasUnknown = false
	for (const child of nestedParts) {
		const childState = resolvePartConfigState(
			child,
			targetProgram,
			targetFilename,
			cache,
			nextVisited,
		)
		if (childState === 'yes') return 'yes'
		if (childState === 'unknown') hasUnknown = true
	}
	return hasUnknown ? 'unknown' : 'no'
}

function collectClassConfigAndParts(
	cls: EstreeNode,
	className: string,
	program: EstreeNode,
	filename: string,
	imports: ReadonlyMap<string, Binding>,
	cache: LocalModuleCache,
): {
	configField: ConfigFieldInfo | undefined
	hasInvalidConfig: boolean
	parts: MountedPart[]
	hasInvalidPart: boolean
} {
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
			const unwrapped = unwrapExpression(arg) ?? arg
			const selfSpec = matchPluxelSpecMemberAccess(unwrapped, imports)
			const isSelfSpecAccess = Boolean(
				selfSpec && selfSpec.property === 'config' && readIdentifier(selfSpec.target) === className,
			)
			const isInline = unwrapped.type !== 'Identifier' && unwrapped.type !== 'MemberExpression'
			configField = {
				member,
				schemaArg: arg,
				unwrappedSchema: unwrapped,
				isSelfSpecAccess,
				isInline,
			}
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
			const state = resolvePartConfigState(partName, program, filename, cache, new Set())
			parts.push({ fieldName, partName, member, state })
		}
	}

	if (configCount > 1) hasInvalidConfig = true
	return { configField, hasInvalidConfig, parts, hasInvalidPart }
}

function parseExistingSpec(member: EstreeNode, isPart: boolean): ParsedExistingSpec | null {
	if (member.declare || member.optional) return null
	const value = getNodeField(member, 'value')
	if (!value) return null
	const inspected = inspectPluxelSpecInitializer(value)
	if (inspected.hasNonConstAs || inspected.expression.type !== 'ObjectExpression') return null

	const allowedKeys = isPart
		? new Set(['config', 'parts'])
		: new Set(['forkable', 'config', 'parts'])
	const seen = new Set<string>()
	let forkable = false
	let configExpr: EstreeNode | undefined
	let hasPartsProp = false
	const parts = new Map<string, string>()

	for (const prop of getNodeArrayField(inspected.expression, 'properties')) {
		if (prop.type !== 'Property' || prop.computed === true || prop.kind !== 'init' || prop.method) {
			return null
		}
		const key = getStaticPropertyName(prop.key, false)
		if (!key || seen.has(key) || !allowedKeys.has(key)) return null
		seen.add(key)
		const propValue = getNodeField(prop, 'value')
		if (!propValue) return null
		if (key === 'forkable') {
			if (!isLiteralTrue(propValue)) return null
			forkable = true
		} else if (key === 'config') {
			configExpr = propValue
		} else if (key === 'parts') {
			hasPartsProp = true
			const inspectedParts = inspectPluxelSpecInitializer(propValue)
			if (inspectedParts.hasNonConstAs || inspectedParts.expression.type !== 'ObjectExpression') {
				return null
			}
			for (const partProp of getNodeArrayField(inspectedParts.expression, 'properties')) {
				if (
					partProp.type !== 'Property' ||
					partProp.computed === true ||
					partProp.kind !== 'init' ||
					partProp.method
				) {
					return null
				}
				const field = getStaticPropertyName(partProp.key, false)
				const partVal = getNodeField(partProp, 'value')
				const partIdent = partVal ? readIdentifier(unwrapExpression(partVal)) : undefined
				if (!field || !partIdent || parts.has(field)) return null
				parts.set(field, partIdent)
			}
		}
	}

	const keyNode = getNodeField(member, 'key')
	const keyText =
		keyNode?.type === 'MemberExpression'
			? `${readIdentifier(keyNode.object) ?? ''}.${getStaticPropertyName(keyNode.property, Boolean(keyNode.computed)) ?? 'PLUXEL_SPEC'}`
			: (readIdentifier(keyNode) ?? 'PLUXEL_SPEC')

	return {
		member,
		specKeyText: keyText,
		hasStatic: member.static === true,
		hasReadonly: member.readonly === true,
		hasAsConst: inspected.hasAsConst,
		forkable,
		configExpr,
		hasPartsProp,
		parts,
	}
}

function formatSpecDeclaration(options: {
	specKeyText: string
	forkable: boolean
	configText?: string
	parts: readonly Readonly<{ fieldName: string; partName: string }>[]
	asConst: boolean
	semicolon: boolean
}): string {
	const entries: string[] = []
	if (options.forkable) entries.push('forkable: true')
	if (options.configText !== undefined) entries.push(`config: ${options.configText}`)
	if (options.parts.length > 0) {
		const partsText = options.parts
			.map(({ fieldName, partName }) =>
				/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(fieldName)
					? `${fieldName}: ${partName}`
					: `${JSON.stringify(fieldName)}: ${partName}`,
			)
			.join(', ')
		entries.push(`parts: { ${partsText} }`)
	}
	return `static readonly [${options.specKeyText}] = { ${entries.join(', ')} }${options.asConst ? ' as const' : ''}${options.semicolon ? ';' : ''}`
}

function findSpecImportPlan(
	program: EstreeNode,
	imports: ReadonlyMap<string, Binding>,
	source: Source,
): {
	specKeyText: string
	importFix?: (fixer: Parameters<NonNullable<OxDiagnosticFix>>[0]) => OxFix
} | null {
	const existing = [...imports.values()].find(
		(binding) =>
			!binding.typeOnly &&
			!binding.namespace &&
			pluginDeclarationPackages.has(binding.source) &&
			binding.imported === 'PLUXEL_SPEC',
	)
	if (existing) return { specKeyText: existing.local }

	const namespace = [...imports.values()].find(
		(binding) =>
			!binding.typeOnly && binding.namespace && pluginDeclarationPackages.has(binding.source),
	)
	if (namespace) return { specKeyText: `${namespace.local}.PLUXEL_SPEC` }

	const coreValueImport = getNodeArrayField(program, 'body').find((statement) => {
		if (statement.type !== 'ImportDeclaration' || statement.importKind === 'type') return false
		const src = getNodeField(statement, 'source')?.value
		if (typeof src !== 'string' || !pluginDeclarationPackages.has(src)) return false
		return getNodeArrayField(statement, 'specifiers').some(
			(spec) => spec.type === 'ImportSpecifier',
		)
	})
	const scopeTarget = coreValueImport ?? program
	const scope = source.getScope(scopeTarget)
	if (
		scope.set.has('PLUXEL_SPEC') ||
		scope.through.some(({ identifier }) => identifier.name === 'PLUXEL_SPEC')
	) {
		return null
	}
	if (coreValueImport) {
		const specifiers = getNodeArrayField(coreValueImport, 'specifiers').filter(
			(spec) => spec.type === 'ImportSpecifier',
		)
		const lastSpecifier = specifiers.at(-1)!
		return {
			specKeyText: 'PLUXEL_SPEC',
			importFix: (fixer) => fixer.insertTextAfter(lastSpecifier, ', PLUXEL_SPEC'),
		}
	}
	const firstStatement = getNodeArrayField(program, 'body')[0]
	return {
		specKeyText: 'PLUXEL_SPEC',
		importFix: (fixer) =>
			firstStatement
				? fixer.insertTextBefore(firstStatement, "import { PLUXEL_SPEC } from '@pluxel/core'\n")
				: fixer.insertTextBeforeRange([0, 0], "import { PLUXEL_SPEC } from '@pluxel/core'\n"),
	}
}

type OxDiagnosticFix = NonNullable<import('../types.ts').OxDiagnostic['fix']>

function lineIndentAt(text: string, offset: number): string {
	const lineStart = text.lastIndexOf('\n', Math.max(0, offset - 1)) + 1
	const match = text.slice(lineStart, offset).match(/^[ \t]*/)
	return match ? match[0] : ''
}

function lineRemovalRange(text: string, start: number, end: number): [number, number] {
	let removeStart = start
	let removeEnd = end
	const lineStart = text.lastIndexOf('\n', Math.max(0, start - 1)) + 1
	if (/^[ \t]*$/.test(text.slice(lineStart, start))) {
		removeStart = lineStart
	}
	while (removeEnd < text.length && (text[removeEnd] === ' ' || text[removeEnd] === '\t')) {
		removeEnd++
	}
	if (text[removeEnd] === '\r' && text[removeEnd + 1] === '\n') {
		removeEnd += 2
	} else if (text[removeEnd] === '\n') {
		removeEnd += 1
	}
	return [removeStart, removeEnd]
}

function removeUnusedSpecImportFix(
	member: EstreeNode,
	imports: ReadonlyMap<string, Binding>,
	source: Source,
): ((fixer: Parameters<OxDiagnosticFix>[0]) => OxFix) | undefined {
	const key = getNodeField(member, 'key')
	const keyName = readIdentifier(key)
	if (!keyName) return undefined
	const binding = imports.get(keyName)
	if (
		!binding ||
		binding.typeOnly ||
		binding.namespace ||
		binding.imported !== 'PLUXEL_SPEC' ||
		!pluginDeclarationPackages.has(binding.source) ||
		binding.specifier.type !== 'ImportSpecifier'
	) {
		return undefined
	}
	const memberStart = member.range?.[0] ?? Number(member.start ?? 0)
	const memberEnd = member.range?.[1] ?? Number(member.end ?? memberStart)
	const [variable] = source.getDeclaredVariables(binding.specifier)
	if (!variable) return undefined
	const hasOtherReference = variable.references.some(({ identifier }) => {
		const refStart = identifier.range?.[0] ?? Number(identifier.start ?? 0)
		const refEnd = identifier.range?.[1] ?? Number(identifier.end ?? refStart)
		return refStart < memberStart || refEnd > memberEnd
	})
	if (hasOtherReference) return undefined

	const specifiers = getNodeArrayField(binding.declaration, 'specifiers')
	if (specifiers.length === 1) {
		const declStart = binding.declaration.range?.[0] ?? Number(binding.declaration.start ?? 0)
		const declEnd = binding.declaration.range?.[1] ?? Number(binding.declaration.end ?? declStart)
		const range = lineRemovalRange(source.text, declStart, declEnd)
		return (fixer) => fixer.removeRange(range)
	}
	const index = specifiers.indexOf(binding.specifier)
	if (index === -1) return undefined
	const specStart = binding.specifier.range?.[0] ?? Number(binding.specifier.start ?? 0)
	const specEnd = binding.specifier.range?.[1] ?? Number(binding.specifier.end ?? specStart)
	if (index > 0) {
		const prev = specifiers[index - 1]!
		const prevEnd = prev.range?.[1] ?? Number(prev.end ?? specStart)
		return (fixer) => fixer.removeRange([prevEnd, specEnd])
	}
	const next = specifiers[index + 1]!
	const nextStart = next.range?.[0] ?? Number(next.start ?? specEnd)
	return (fixer) => fixer.removeRange([specStart, nextStart])
}

function sameParts(
	existing: ReadonlyMap<string, string>,
	hasPartsProp: boolean,
	desired: readonly Readonly<{ fieldName: string; partName: string }>[],
): boolean {
	if (desired.length === 0) return !hasPartsProp
	if (!hasPartsProp || existing.size !== desired.length) return false
	for (const { fieldName, partName } of desired) {
		if (existing.get(fieldName) !== partName) return false
	}
	return true
}

function makeMissingSpecAdapter(
	cls: EstreeNode,
	className: string,
	configField: ConfigFieldInfo | undefined,
	desiredParts: readonly Readonly<{ fieldName: string; partName: string }>[],
	program: EstreeNode,
	imports: ReadonlyMap<string, Binding>,
): AdaptFinding {
	return (finding, source) => {
		if (configField?.isSelfSpecAccess) return finding
		const importPlan = findSpecImportPlan(program, imports, source)
		if (!importPlan) return finding
		const body = getNodeField(cls, 'body')
		const firstMember = body ? getNodeArrayField(body, 'body')[0] : undefined
		if (!body || !firstMember) return finding
		const firstStart = firstMember.range?.[0] ?? Number(firstMember.start ?? 0)
		const indent = lineIndentAt(source.text, firstStart)
		const configText = configField ? source.getText(configField.schemaArg) : undefined
		const specLine = formatSpecDeclaration({
			specKeyText: importPlan.specKeyText,
			forkable: false,
			configText,
			parts: desiredParts,
			asConst: false,
			semicolon: false,
		})
		return {
			...finding,
			fix: (fixer) => {
				const fixes: OxFix[] = []
				if (importPlan.importFix) fixes.push(importPlan.importFix(fixer))
				fixes.push(fixer.insertTextBefore(firstMember, `${specLine}\n${indent}`))
				if (configField?.isInline) {
					fixes.push(
						fixer.replaceText(
							configField.schemaArg,
							`${className}[${importPlan.specKeyText}].config`,
						),
					)
				}
				return fixes
			},
		}
	}
}

function makeUpdateSpecAdapter(
	parsed: ParsedExistingSpec,
	className: string,
	configField: ConfigFieldInfo | undefined,
	desiredParts: readonly Readonly<{ fieldName: string; partName: string }>[],
): AdaptFinding {
	return (finding, source) => {
		if (configField?.isSelfSpecAccess && !parsed.configExpr) return finding
		const memberText = source.getText(parsed.member)
		const semicolon = memberText.trimEnd().endsWith(';')
		let configText: string | undefined
		if (configField) {
			configText = configField.isSelfSpecAccess
				? source.getText(parsed.configExpr!)
				: source.getText(configField.schemaArg)
		}
		const replacement = formatSpecDeclaration({
			specKeyText: parsed.specKeyText,
			forkable: parsed.forkable,
			configText,
			parts: desiredParts,
			asConst: parsed.forkable || parsed.hasAsConst,
			semicolon,
		})
		return {
			...finding,
			fix: (fixer) => {
				const fixes: OxFix[] = [fixer.replaceText(parsed.member, replacement)]
				if (configField?.isInline) {
					fixes.push(
						fixer.replaceText(configField.schemaArg, `${className}[${parsed.specKeyText}].config`),
					)
				}
				return fixes
			},
		}
	}
}

function makeRemoveEmptySpecAdapter(
	member: EstreeNode,
	imports: ReadonlyMap<string, Binding>,
): AdaptFinding {
	return (finding, source) => {
		const start = member.range?.[0] ?? Number(member.start ?? 0)
		const end = member.range?.[1] ?? Number(member.end ?? start)
		const range = lineRemovalRange(source.text, start, end)
		const importFix = removeUnusedSpecImportFix(member, imports, source)
		return {
			...finding,
			fix: (fixer) => {
				const fixes: OxFix[] = []
				if (importFix) fixes.push(importFix(fixer))
				fixes.push(fixer.removeRange(range))
				return fixes
			},
		}
	}
}

const pluginSpecSync = createRule(
	{
		type: 'problem',
		fixable: 'code',
		docs: {
			description:
				'Keep static readonly [PLUXEL_SPEC] synchronized with this.$use.config() and configured this.$use.part() fields',
		},
		messages: {
			abstractSpec: 'Abstract class {{name}} must not declare static readonly [PLUXEL_SPEC].',
			invalidOwner:
				'{{name}} declares [PLUXEL_SPEC] but is not a concrete @Plugin or PluginPart class.',
			duplicateSpec: '{{name}} must declare static readonly [PLUXEL_SPEC] at most once.',
			invalidShape:
				'{{name}} [PLUXEL_SPEC] must be a plain object literal with static readonly modifier and valid keys (forkable, config, parts). Fix manually.',
			missingSpec:
				'{{name}} uses configuration or configured PluginParts and must declare static readonly [PLUXEL_SPEC].',
			inlineHoist:
				'{{name}} passes an inline schema to this.$use.config(); hoist it to static readonly [PLUXEL_SPEC] and reference {{name}}[PLUXEL_SPEC].config.',
			missingModifier: '{{name}} [PLUXEL_SPEC] must use `static readonly [PLUXEL_SPEC] = { ... }`.',
			missingAsConst:
				'{{name}} [PLUXEL_SPEC] declares `forkable: true` and must end with `as const`.',
			outOfSync:
				'{{name}} [PLUXEL_SPEC] is out of sync with this.$use.config() / configured this.$use.part() declarations.',
			emptySpec:
				'{{name}} declares an empty static readonly [PLUXEL_SPEC] without forkable, config, or configured parts; remove it.',
			uncertainPart:
				'Cannot statically determine whether PluginPart `{{part}}` (field `{{field}}`) has configuration; verify {{name}} static readonly [PLUXEL_SPEC] manually.',
		},
	},
	(context) => ({
		Program(program) {
			if (/\.d\.[cm]?ts$/i.test(context.filename)) return
			const { classes, imports } = context.module
			const localCache: LocalModuleCache = new Map()

			for (const cls of classes) {
				if (cls.declare) continue
				const className = getStaticPropertyName(cls.id)
				if (!className) continue
				const { marker, part } = pluginClassBindings(program, cls, [])
				const isAbstract = cls.abstract === true
				const isConcretePlugin = Boolean(marker && !isAbstract && !part)
				const isConcretePart = Boolean(part && !isAbstract && !marker)
				const specMembers = findPluxelSpecMembers(cls, imports)

				if (isAbstract && specMembers.length > 0) {
					report(context, specMembers[0]!, 'abstractSpec', { name: className })
					continue
				}
				if (!isConcretePlugin && !isConcretePart) {
					if (specMembers.length > 0) {
						report(context, specMembers[0]!, 'invalidOwner', { name: className })
					}
					continue
				}
				if (specMembers.length > 1) {
					report(context, specMembers[1]!, 'duplicateSpec', { name: className })
					continue
				}

				const { configField, hasInvalidConfig, parts, hasInvalidPart } = collectClassConfigAndParts(
					cls,
					className,
					program,
					context.filename,
					imports,
					localCache,
				)
				if (hasInvalidConfig || hasInvalidPart) continue

				const existingMember = specMembers[0]
				if (!existingMember) {
					const uncertain = parts.find((item) => item.state === 'unknown')
					const configuredParts = parts
						.filter((item) => item.state === 'yes')
						.map(({ fieldName, partName }) => ({ fieldName, partName }))

					if (uncertain) {
						report(context, uncertain.member, 'uncertainPart', {
							name: className,
							field: uncertain.fieldName,
							part: uncertain.partName,
						})
						continue
					}
					if (!configField && configuredParts.length === 0) continue

					report(
						context,
						configField?.member ?? cls,
						configField?.isInline ? 'inlineHoist' : 'missingSpec',
						{ name: className },
						makeMissingSpecAdapter(cls, className, configField, configuredParts, program, imports),
					)
					continue
				}

				const parsed = parseExistingSpec(existingMember, isConcretePart)
				if (!parsed) {
					report(context, existingMember, 'invalidShape', { name: className })
					continue
				}

				const uncertain = parts.find(
					(item) => item.state === 'unknown' && parsed.parts.get(item.fieldName) !== item.partName,
				)
				if (uncertain) {
					report(context, uncertain.member, 'uncertainPart', {
						name: className,
						field: uncertain.fieldName,
						part: uncertain.partName,
					})
					continue
				}

				const desiredParts = parts
					.filter(
						(item) =>
							item.state === 'yes' ||
							(item.state === 'unknown' && parsed.parts.get(item.fieldName) === item.partName),
					)
					.map(({ fieldName, partName }) => ({ fieldName, partName }))

				if (!parsed.forkable && !configField && desiredParts.length === 0) {
					report(
						context,
						existingMember,
						'emptySpec',
						{ name: className },
						makeRemoveEmptySpecAdapter(existingMember, imports),
					)
					continue
				}

				const needsModifier = !parsed.hasStatic || !parsed.hasReadonly
				const needsAsConst = parsed.forkable && !parsed.hasAsConst
				const needsPartsSync = !sameParts(parsed.parts, parsed.hasPartsProp, desiredParts)

				let needsConfigSync = false
				let needsInlineHoist = false
				if (configField) {
					if (configField.isInline) {
						needsInlineHoist = true
						needsConfigSync = true
					} else if (configField.isSelfSpecAccess) {
						if (!parsed.configExpr) needsConfigSync = true
					} else if (!parsed.configExpr) {
						needsConfigSync = true
					} else {
						const existingUnwrapped = unwrapExpression(parsed.configExpr) ?? parsed.configExpr
						const expectedName = readIdentifier(configField.unwrappedSchema)
						const actualName = readIdentifier(existingUnwrapped)
						if (expectedName && actualName) {
							if (expectedName !== actualName) needsConfigSync = true
						} else if (
							existingUnwrapped.type !== configField.unwrappedSchema.type ||
							getStaticPropertyName(existingUnwrapped) !==
								getStaticPropertyName(configField.unwrappedSchema)
						) {
							// Compare full source text inside adapter if complex member expression, or conservatively check start/end.
							const sameMember =
								existingUnwrapped.type === 'MemberExpression' &&
								configField.unwrappedSchema.type === 'MemberExpression' &&
								readIdentifier(existingUnwrapped.object) ===
									readIdentifier(configField.unwrappedSchema.object) &&
								getStaticPropertyName(
									existingUnwrapped.property,
									Boolean(existingUnwrapped.computed),
								) ===
									getStaticPropertyName(
										configField.unwrappedSchema.property,
										Boolean(configField.unwrappedSchema.computed),
									)
							if (!sameMember) needsConfigSync = true
						}
					}
				} else if (parsed.configExpr) {
					needsConfigSync = true
				}

				if (!needsModifier && !needsAsConst && !needsPartsSync && !needsConfigSync) continue

				const messageId = needsInlineHoist
					? 'inlineHoist'
					: needsConfigSync || needsPartsSync
						? 'outOfSync'
						: needsModifier
							? 'missingModifier'
							: 'missingAsConst'

				report(
					context,
					existingMember,
					messageId,
					{ name: className },
					makeUpdateSpecAdapter(parsed, className, configField, desiredParts),
				)
			}
		},
	}),
)

export const pluginSpecSyncRules: Record<'plugin-spec-sync', SourceLintRule> = {
	'plugin-spec-sync': pluginSpecSync,
}
