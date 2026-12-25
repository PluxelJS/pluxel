import { isPluginCategory, isStartTimeoutMs } from '@pluxel/core/toolchain'
import {
	getNodeArrayField,
	getNodeField,
	getStaticPropertyName,
	isNodeLike,
	nodeSpan,
	readIdentifier,
	readLiteralString,
	unwrapExpression,
	walkAst,
	type EstreeNode,
} from './ast.ts'
import { bindingNames, factoryBindings } from './config-scope.ts'
import {
	dollarUseCall,
	findDollarSpecMembers,
	findForkableMembers,
	type ModuleBindings,
} from './plugin-ast.ts'

export type PluginClassRole = 'plugin' | 'abstract' | 'part' | 'other'

export type ContractIssue<Code extends string = string> = Readonly<{
	code: Code
	node: EstreeNode
	compilerTag: string
	message: string
}>

export type MarkerIssueCode =
	| 'tooManyArgs'
	| 'nonObjectOptions'
	| 'nonLiteralOption'
	| 'duplicateOption'
	| 'invalidProvides'
	| 'undefinedProvides'
	| 'invalidDisplayName'
	| 'invalidCategory'
	| 'invalidStartTimeoutMs'
	| 'legacyForkable'
	| 'unsupportedOption'

export type ValidatedPluginMarker = Readonly<{
	providesName?: string
	optionsObject?: EstreeNode
	legacyForkableProperty?: Readonly<{
		property: EstreeNode
		value: unknown
		totalProperties: number
	}>
	issues: readonly ContractIssue<MarkerIssueCode>[]
}>

function literalNumber(value: unknown): number | undefined {
	if (!isNodeLike(value)) return undefined
	return value.type === 'Literal' && typeof value.value === 'number' ? value.value : undefined
}

function unwrapParentheses(value: unknown): EstreeNode | null {
	let current = isNodeLike(value) ? value : null
	while (current?.type === 'ParenthesizedExpression') {
		current = getNodeField(current, 'expression')
	}
	return current
}

/** Validate `@Plugin(...)` options object once for both source lint and semantic lowering. */
export function validatePluginMarker(
	className: string,
	marker: EstreeNode | undefined,
): ValidatedPluginMarker {
	const expression = marker ? getNodeField(marker, 'expression') : null
	if (!expression || expression.type !== 'CallExpression') return { issues: [] }
	const args = getNodeArrayField(expression, 'arguments')
	if (args.length === 0) return { issues: [] }
	const issues: ContractIssue<MarkerIssueCode>[] = []
	if (args.length > 1) {
		issues.push({
			code: 'tooManyArgs',
			node: expression,
			compilerTag: 'pluxel:plugin-marker',
			message: `${className} @Plugin() accepts at most one options object argument`,
		})
		return { issues }
	}
	const optionsNode = args[0]!
	if (optionsNode.type !== 'ObjectExpression') {
		issues.push({
			code: 'nonObjectOptions',
			node: optionsNode,
			compilerTag: 'pluxel:plugin-marker',
			message: `${className} @Plugin() options must be a plain object literal (use @Plugin({ provides: Token }) instead of positional arguments)`,
		})
		return { issues }
	}
	const properties = getNodeArrayField(optionsNode, 'properties')
	const seen = new Set<string>()
	let providesName: string | undefined
	let legacyForkableProperty: ValidatedPluginMarker['legacyForkableProperty']
	for (const property of properties) {
		if (
			property.type !== 'Property' ||
			property.computed === true ||
			property.kind !== 'init' ||
			property.method === true
		) {
			issues.push({
				code: 'nonLiteralOption',
				node: property,
				compilerTag: 'pluxel:plugin-marker',
				message: `${className} @Plugin() options must use literal fields`,
			})
			continue
		}
		const key = getStaticPropertyName(property.key, false)
		if (!key || seen.has(key)) {
			issues.push({
				code: 'duplicateOption',
				node: property,
				compilerTag: 'pluxel:plugin-marker',
				message: `${className} duplicate or invalid @Plugin option ${JSON.stringify(key)}`,
			})
			continue
		}
		seen.add(key)
		if (key === 'provides') {
			const value = getNodeField(property, 'value')
			if (value?.type !== 'Identifier') {
				issues.push({
					code: 'invalidProvides',
					node: value ?? property,
					compilerTag: 'pluxel:plugin-marker',
					message: `${className} @Plugin({ provides }) must be a Plugin token identifier`,
				})
				continue
			}
			const name = readIdentifier(value)
			if (!name || name === 'undefined') {
				issues.push({
					code: 'undefinedProvides',
					node: value,
					compilerTag: 'pluxel:plugin-marker',
					message: `${className} @Plugin({ provides }) must not be undefined`,
				})
				continue
			}
			providesName = name
			continue
		}
		if (key === 'displayName') {
			const value = readLiteralString(property.value)
			if (!value?.trim()) {
				issues.push({
					code: 'invalidDisplayName',
					node: getNodeField(property, 'value') ?? property,
					compilerTag: 'pluxel:plugin-marker',
					message: `${className} displayName must be a non-empty string literal`,
				})
			}
			continue
		}
		if (key === 'category') {
			const value = readLiteralString(property.value)
			if (!isPluginCategory(value)) {
				issues.push({
					code: 'invalidCategory',
					node: getNodeField(property, 'value') ?? property,
					compilerTag: 'pluxel:plugin-marker',
					message: `${className} category must be a non-empty string literal of at most 64 characters`,
				})
			}
			continue
		}
		if (key === 'startTimeoutMs') {
			const value = literalNumber(property.value)
			if (!isStartTimeoutMs(value)) {
				issues.push({
					code: 'invalidStartTimeoutMs',
					node: getNodeField(property, 'value') ?? property,
					compilerTag: 'pluxel:plugin-marker',
					message: `${className} startTimeoutMs must be an integer literal from 1 to 2147483647`,
				})
			}
			continue
		}
		if (key === 'forkable') {
			const unwrapped = unwrapParentheses(property.value)
			legacyForkableProperty = {
				property,
				value: unwrapped?.type === 'Literal' ? unwrapped.value : undefined,
				totalProperties: properties.length,
			}
			issues.push({
				code: 'legacyForkable',
				node: property,
				compilerTag: 'pluxel:plugin-marker',
				message: `${className} forkable moved from @Plugin() to static readonly forkable = true`,
			})
			continue
		}
		issues.push({
			code: 'unsupportedOption',
			node: property,
			compilerTag: 'pluxel:plugin-marker',
			message: `${className} unsupported @Plugin option ${JSON.stringify(key)}`,
		})
	}
	return {
		...(providesName ? { providesName } : {}),
		optionsObject: optionsNode,
		...(legacyForkableProperty ? { legacyForkableProperty } : {}),
		issues,
	}
}

export type ForkableIssueCode =
	| 'abstractForkable'
	| 'partForkable'
	| 'nonPluginForkable'
	| 'duplicateForkable'
	| 'missingReadonly'
	| 'invalidModifier'
	| 'nonTrueLiteral'

export type ValidatedForkable = Readonly<{
	forkable: boolean
	member?: EstreeNode
	issues: readonly ContractIssue<ForkableIssueCode>[]
}>

/** Validate `static readonly forkable = true` once for both source lint and semantic lowering. */
export function validateForkableContract(
	classNode: EstreeNode,
	className: string,
	role: PluginClassRole,
): ValidatedForkable {
	const members = findForkableMembers(classNode)
	if (members.length === 0) return { forkable: false, issues: [] }
	const issues: ContractIssue<ForkableIssueCode>[] = []
	if (role === 'abstract') {
		issues.push({
			code: 'abstractForkable',
			node: members[0]!,
			compilerTag: 'pluxel:plugin-spec',
			message: `abstract class ${className} must not declare static readonly forkable`,
		})
		return { forkable: false, member: members[0], issues }
	}
	if (role === 'part') {
		issues.push({
			code: 'partForkable',
			node: members[0]!,
			compilerTag: 'pluxel:plugin-spec',
			message: `${className} PluginPart must not declare forkable`,
		})
		return { forkable: false, member: members[0], issues }
	}
	if (role !== 'plugin') {
		issues.push({
			code: 'nonPluginForkable',
			node: members[0]!,
			compilerTag: 'pluxel:plugin-spec',
			message: `${className} forkable is only valid on a concrete @Plugin class`,
		})
		return { forkable: false, member: members[0], issues }
	}
	if (members.length > 1) {
		issues.push({
			code: 'duplicateForkable',
			node: members[1]!,
			compilerTag: 'pluxel:plugin-spec',
			message: `${className} must declare static readonly forkable at most once`,
		})
		return { forkable: false, member: members[0], issues }
	}
	const member = members[0]!
	const value = getNodeField(member, 'value')
	const unwrapped = unwrapParentheses(value)
	const isLiteralTrue = unwrapped?.type === 'Literal' && unwrapped.value === true
	if (
		member.type === 'PropertyDefinition' &&
		member.static === true &&
		member.readonly !== true &&
		member.declare !== true &&
		member.optional !== true &&
		member.computed !== true
	) {
		issues.push({
			code: 'missingReadonly',
			node: member,
			compilerTag: 'pluxel:plugin-spec',
			message: `${className} must declare static readonly forkable = true`,
		})
		if (!isLiteralTrue) {
			issues.push({
				code: 'nonTrueLiteral',
				node: value ?? member,
				compilerTag: 'pluxel:plugin-spec',
				message: `${className}.forkable must be the boolean literal true`,
			})
		}
		return { forkable: false, member, issues }
	}
	if (
		member.type !== 'PropertyDefinition' ||
		member.static !== true ||
		member.readonly !== true ||
		member.declare === true ||
		member.optional === true ||
		member.computed === true
	) {
		issues.push({
			code: 'invalidModifier',
			node: member,
			compilerTag: 'pluxel:plugin-spec',
			message: `${className} must declare static readonly forkable = true`,
		})
		return { forkable: false, member, issues }
	}
	if (!isLiteralTrue) {
		issues.push({
			code: 'nonTrueLiteral',
			node: value ?? member,
			compilerTag: 'pluxel:plugin-spec',
			message: `${className}.forkable must be the boolean literal true`,
		})
		return { forkable: false, member, issues }
	}
	return { forkable: true, member, issues }
}

export type DollarSpecMemberIssueCode =
	| 'abstractSpec'
	| 'invalidOwner'
	| 'duplicateSpec'
	| 'runtimeSpec'
	| 'invalidModifier'

export type ValidatedDollarSpecMember = Readonly<{
	member?: EstreeNode
	issues: readonly ContractIssue<DollarSpecMemberIssueCode>[]
}>

/** Validate own `$spec` member syntax/modifiers once for both source lint and semantic lowering. */
export function validateDollarSpecMember(
	classNode: EstreeNode,
	className: string,
	role: PluginClassRole,
): ValidatedDollarSpecMember {
	const specMembers = findDollarSpecMembers(classNode)
	if (specMembers.length === 0) return { issues: [] }
	if (role === 'abstract') {
		return {
			issues: [
				{
					code: 'abstractSpec',
					node: specMembers[0]!,
					compilerTag: 'pluxel:plugin-spec',
					message: `abstract class ${className} must not declare $spec`,
				},
			],
		}
	}
	if (role !== 'plugin' && role !== 'part') {
		return {
			issues: [
				{
					code: 'invalidOwner',
					node: specMembers[0]!,
					compilerTag: 'pluxel:plugin-spec',
					message: `${className} $spec is only valid on a concrete @Plugin or PluginPart`,
				},
			],
		}
	}
	if (specMembers.length > 1) {
		return {
			issues: [
				{
					code: 'duplicateSpec',
					node: specMembers[1]!,
					compilerTag: 'pluxel:plugin-spec',
					message: `${className} must declare $spec at most once`,
				},
			],
		}
	}
	const member = specMembers[0]!
	const memberValue = getNodeField(member, 'value')
	if (member.type !== 'PropertyDefinition' || member.declare !== true || memberValue !== null) {
		return {
			issues: [
				{
					code: 'runtimeSpec',
					node: member,
					compilerTag: 'pluxel:plugin-spec',
					message: `${className}.$spec must be type-only (declare static readonly $spec: ...), not a runtime property`,
				},
			],
		}
	}
	if (
		member.static !== true ||
		member.readonly !== true ||
		member.accessibility === 'private' ||
		member.accessibility === 'protected' ||
		member.optional === true ||
		member.computed === true ||
		!getNodeField(member, 'typeAnnotation')
	) {
		return {
			issues: [
				{
					code: 'invalidModifier',
					node: member,
					compilerTag: 'pluxel:plugin-spec',
					message: `${className} must declare $spec as declare static readonly $spec: ... with public visibility`,
				},
			],
		}
	}
	return { member, issues: [] }
}

export type CallerViewIssueCode = 'privateBrand' | 'callableField' | 'declaredField'

function isStaticallyCallableFieldInitializer(initializer: EstreeNode): boolean {
	const unwrapped = unwrapExpression(initializer)
	if (!unwrapped) return false
	if (unwrapped.type === 'ArrowFunctionExpression' || unwrapped.type === 'FunctionExpression') {
		return true
	}
	if (unwrapped.type !== 'CallExpression') return false
	const callee = unwrapExpression(unwrapped.callee)
	return (
		callee?.type === 'MemberExpression' &&
		getStaticPropertyName(callee.property, Boolean(callee.computed)) === 'bind'
	)
}

/** Validate CallerView prohibitions on a class in a Plugin inheritance chain. */
export function validateCallerViewMembers(
	classNode: EstreeNode,
	className: string,
	options: { skipDollarUsePrivate?: boolean } = {},
): readonly ContractIssue<CallerViewIssueCode>[] {
	const body = getNodeField(classNode, 'body')
	if (!body) return []
	const issues: ContractIssue<CallerViewIssueCode>[] = []
	for (const member of getNodeArrayField(body, 'body')) {
		if (member.static === true) continue
		const key = getNodeField(member, 'key')
		if (key?.type === 'PrivateIdentifier') {
			if (
				options.skipDollarUsePrivate &&
				member.type === 'PropertyDefinition' &&
				(dollarUseCall(member.value, 'config') || dollarUseCall(member.value, 'part'))
			) {
				continue
			}
			issues.push({
				code: 'privateBrand',
				node: member,
				compilerTag: 'pluxel:plugin-caller-view',
				message: `plugin_caller_view_private_brand_unsupported: ${className} declares an ECMAScript instance #private member; Plugin dependency facades require closure-backed or ordinary TypeScript-private state`,
			})
			continue
		}
		if (member.type !== 'PropertyDefinition') continue
		if (member.declare === true) {
			const name = getStaticPropertyName(member.key, Boolean(member.computed)) ?? '<computed>'
			issues.push({
				code: 'declaredField',
				node: member,
				compilerTag: 'pluxel:plugin-caller-view',
				message: `plugin_caller_view_declared_field_unsupported: ${className}.${name} is a type-only declared instance field; Plugin dependency facades require construction-time fields or prototype methods`,
			})
			continue
		}
		const initializer = getNodeField(member, 'value')
		if (initializer && isStaticallyCallableFieldInitializer(initializer)) {
			const name = getStaticPropertyName(member.key, Boolean(member.computed)) ?? '<computed>'
			issues.push({
				code: 'callableField',
				node: member,
				compilerTag: 'pluxel:plugin-caller-view',
				message: `plugin_caller_view_callable_field_unsupported: ${className}.${name} is a function-valued instance field; Plugin dependency callable surfaces must use prototype methods`,
			})
		}
	}
	return issues
}

export type PartOccurrenceIssueCode =
	| 'owner'
	| 'staticField'
	| 'privateField'
	| 'dynamicField'
	| 'duplicateField'
	| 'argument'
	| 'typeOnly'
	| 'invalidTarget'
	| 'nonDirect'

export type ValidatedPartOccurrence = Readonly<{
	fieldName: string
	partName: string
	member: EstreeNode
	call: EstreeNode
}>

export type ValidatedPartOccurrences = Readonly<{
	occurrences: readonly ValidatedPartOccurrence[]
	issues: readonly ContractIssue<PartOccurrenceIssueCode>[]
}>

/** Validate `this.$use.part(...)` occurrences inside a single class for both lint and compiler. */
export function validateClassPartOccurrences(
	classNode: EstreeNode,
	className: string,
	role: PluginClassRole,
	moduleIndex: ModuleBindings,
	isLocalPart: (name: string) => boolean,
): ValidatedPartOccurrences {
	const body = getNodeField(classNode, 'body')
	if (!body) return { occurrences: [], issues: [] }
	const occurrences: ValidatedPartOccurrence[] = []
	const issues: ContractIssue<PartOccurrenceIssueCode>[] = []
	const directCallStarts = new Set<number>()
	const fields = new Set<string>()
	for (const member of getNodeArrayField(body, 'body')) {
		if (member.type !== 'PropertyDefinition') continue
		const call = dollarUseCall(member.value, 'part')
		if (!call) continue
		directCallStarts.add(nodeSpan(call)[0])
		if (role !== 'plugin' && role !== 'part') {
			issues.push({
				code: 'owner',
				node: call,
				compilerTag: 'pluxel:plugin-part',
				message: `${className} declares this.$use.part() but is not a concrete @Plugin or PluginPart`,
			})
			continue
		}
		if (member.static === true) {
			issues.push({
				code: 'staticField',
				node: member,
				compilerTag: 'pluxel:plugin-part',
				message: `${className} this.$use.part() must be an instance field`,
			})
			continue
		}
		if (getNodeField(member, 'key')?.type === 'PrivateIdentifier') {
			issues.push({
				code: 'privateField',
				node: member,
				compilerTag: 'pluxel:plugin-part',
				message: `${className} Part field must not use #private syntax`,
			})
			continue
		}
		const fieldName = getStaticPropertyName(member.key, false)
		if (!fieldName || member.computed === true) {
			issues.push({
				code: 'dynamicField',
				node: member,
				compilerTag: 'pluxel:plugin-part',
				message: `${className} Part field name must be static`,
			})
			continue
		}
		if (fields.has(fieldName)) {
			issues.push({
				code: 'duplicateField',
				node: member,
				compilerTag: 'pluxel:plugin-part',
				message: `${className} declares duplicate Part field ${fieldName}`,
			})
			continue
		}
		fields.add(fieldName)
		const args = getNodeArrayField(call, 'arguments')
		const argument = args[0]
		const partName = args.length === 1 ? readIdentifier(argument) : undefined
		if (!partName || argument?.type === 'SpreadElement') {
			issues.push({
				code: 'argument',
				node: call,
				compilerTag: 'pluxel:plugin-part',
				message: `${className}.${fieldName} expects this.$use.part(PluginPartClass) with one value identifier`,
			})
			continue
		}
		const binding = moduleIndex.imports.get(partName)
		if (binding?.typeOnly) {
			issues.push({
				code: 'typeOnly',
				node: argument!,
				compilerTag: 'pluxel:plugin-part',
				message: `${className}.${fieldName} Part ${partName} must use a value import`,
			})
			continue
		}
		if (!binding && !isLocalPart(partName)) {
			issues.push({
				code: 'invalidTarget',
				node: argument!,
				compilerTag: 'pluxel:plugin-part',
				message: `${className}.${fieldName} target ${partName} must be an imported value or direct PluginPart subclass`,
			})
			continue
		}
		occurrences.push({ fieldName, partName, member, call })
	}
	walkAst(classNode, (node) => {
		if (node.type !== 'CallExpression' || !dollarUseCall(node, 'part')) return
		if (!directCallStarts.has(nodeSpan(node)[0])) {
			issues.push({
				code: 'nonDirect',
				node,
				compilerTag: 'pluxel:plugin-part',
				message: `${className} this.$use.part() must be the complete initializer of a normal class field`,
			})
		}
	})
	return { occurrences, issues }
}

/** Detect same-module PluginPart containment cycles. */
export function findLocalPartCycles(
	owners: readonly Readonly<{
		className: string
		isPlugin: boolean
		occurrences: readonly ValidatedPartOccurrence[]
	}>[],
	isLocalPart: (name: string) => boolean,
): readonly ContractIssue<'cyclicContainment'>[] {
	const edges = new Map(owners.map((owner) => [owner.className, owner.occurrences]))
	const issues: ContractIssue<'cyclicContainment'>[] = []
	const reportedNodes = new Set<EstreeNode>()
	// 0/absent = unvisited, 1 = active on current DFS stack, 2 = finished
	const color = new Map<string, 1 | 2>()
	const visit = (name: string, path: readonly string[]): void => {
		color.set(name, 1)
		for (const occurrence of edges.get(name) ?? []) {
			if (!isLocalPart(occurrence.partName)) continue
			const nextPath = [...path, occurrence.fieldName]
			const state = color.get(occurrence.partName)
			if (state === 1) {
				if (!reportedNodes.has(occurrence.call)) {
					reportedNodes.add(occurrence.call)
					issues.push({
						code: 'cyclicContainment',
						node: occurrence.call,
						compilerTag: 'pluxel:plugin-part',
						message: `local PluginPart containment cycle at ${nextPath.join('.')}`,
					})
				}
				continue
			}
			if (state === 2) continue
			visit(occurrence.partName, nextPath)
		}
		color.set(name, 2)
	}
	for (const owner of owners) {
		if (!owner.isPlugin && !isLocalPart(owner.className)) continue
		if (color.has(owner.className)) continue
		visit(owner.className, [])
	}
	return issues
}

export type InitIssueCode =
	| 'paramPattern'
	| 'abstractCall'
	| 'invalidRefArg'
	| 'asyncAttachTo'
	| 'nonTopLevelCall'
	| 'unsupportedMember'
	| 'escapedParam'
	| 'redeclaredParam'

export type ValidatedInitOptional = Readonly<{
	refName: string
	node: EstreeNode
}>

export type ValidatedInitAttachment = Readonly<{
	refName: string
	start: number
	end: number
	callbackEnd: number
	node: EstreeNode
}>

export type ValidatedPluginInit = Readonly<{
	optionals: readonly ValidatedInitOptional[]
	attachments: readonly ValidatedInitAttachment[]
	issues: readonly ContractIssue<InitIssueCode>[]
}>

const INIT_RUNTIME_MEMBERS = new Set(['signal', 'onConfigUpdate', 'configControl'])
const TS_RUNTIME_EXPRESSION_TYPES = new Set([
	'TSAsExpression',
	'TSSatisfiesExpression',
	'TSTypeAssertion',
	'TSNonNullExpression',
	'TSInstantiationExpression',
	'TSParameterProperty',
	'TSEnumDeclaration',
])
const SKIPPED_INIT_AST_KEYS = new Set([
	'parent',
	'typeAnnotation',
	'typeParameters',
	'typeArguments',
	'returnType',
	'superTypeArguments',
	'implements',
	'decorators',
])

function directLexicalBlockBindings(statements: readonly EstreeNode[]): Set<string> {
	const names = new Set<string>()
	for (const stmt of statements) {
		if (stmt.type === 'VariableDeclaration' && stmt.kind !== 'var') {
			for (const decl of getNodeArrayField(stmt, 'declarations')) {
				bindingNames(getNodeField(decl, 'id') ?? undefined, names)
			}
		} else if (stmt.type === 'FunctionDeclaration' || stmt.type === 'ClassDeclaration') {
			bindingNames(getNodeField(stmt, 'id') ?? undefined, names)
		}
	}
	return names
}

function isSuperInitCallWithArg(call: EstreeNode, argIdent: EstreeNode): boolean {
	if (call.type !== 'CallExpression') return false
	const callee = unwrapParentheses(call.callee)
	if (callee?.type !== 'MemberExpression' || getNodeField(callee, 'object')?.type !== 'Super')
		return false
	const method = getStaticPropertyName(callee.property, Boolean(callee.computed))
	if (method !== 'init') return false
	const args = getNodeArrayField(call, 'arguments')
	if (args.length !== 1) return false
	const first = args[0]!
	if (first.type === 'SpreadElement') return false
	return unwrapParentheses(first) === argIdent
}

/** Validate `init(setup: PluginInit)` lexical usage once for both source lint and semantic lowering. */
export function validatePluginInit(
	classNode: EstreeNode,
	className: string,
	isAbstract: boolean,
	knownRefNames: ReadonlySet<string>,
): ValidatedPluginInit {
	const classBody = getNodeField(classNode, 'body')
	if (!classBody) return { optionals: [], attachments: [], issues: [] }
	const member = getNodeArrayField(classBody, 'body').find(
		(item) =>
			item.type === 'MethodDefinition' &&
			!item.static &&
			item.kind === 'method' &&
			getStaticPropertyName(item.key, Boolean(item.computed)) === 'init',
	)
	const fn = member ? getNodeField(member, 'value') : null
	const body = fn ? getNodeField(fn, 'body') : null
	if (!fn || !body) return { optionals: [], attachments: [], issues: [] }

	const params = getNodeArrayField(fn, 'params')
	const firstParamIndex =
		params[0]?.type === 'Identifier' && readIdentifier(params[0]) === 'this' ? 1 : 0
	const firstParam = params[firstParamIndex]
	if (!firstParam) return { optionals: [], attachments: [], issues: [] }
	if (firstParam.type !== 'Identifier') {
		return {
			optionals: [],
			attachments: [],
			issues: [
				{
					code: 'paramPattern',
					node: firstParam,
					compilerTag: 'pluxel:plugin-init',
					message: `${className} init() first parameter must be a simple identifier`,
				},
			],
		}
	}
	const paramName = readIdentifier(firstParam)!
	const optionals: ValidatedInitOptional[] = []
	const attachments: ValidatedInitAttachment[] = []
	const issues: ContractIssue<InitIssueCode>[] = []
	const acceptedMembers = new Set<EstreeNode>()

	const matchParamCall = (
		call: EstreeNode,
	): Readonly<{ method: 'optional' | 'attachTo'; member: EstreeNode }> | undefined => {
		if (call.type !== 'CallExpression' || call.optional === true) return undefined
		const callee = unwrapParentheses(call.callee)
		if (callee?.type !== 'MemberExpression' || callee.optional === true) return undefined
		const obj = getNodeField(callee, 'object')
		if (obj?.type !== 'Identifier' || readIdentifier(obj) !== paramName) return undefined
		const name = getStaticPropertyName(callee.property, Boolean(callee.computed))
		if (name !== 'optional' && name !== 'attachTo') return undefined
		return { method: name, member: callee }
	}

	for (const statement of getNodeArrayField(body, 'body')) {
		const variable = statement.type === 'VariableDeclaration' && statement.kind === 'const'
		const values = variable
			? getNodeArrayField(statement, 'declarations').map((decl) => getNodeField(decl, 'init'))
			: statement.type === 'ExpressionStatement'
				? [getNodeField(statement, 'expression')]
				: []
		for (const rawValue of values) {
			const call = unwrapParentheses(rawValue)
			if (!call) continue
			const matched = matchParamCall(call)
			if (!matched) continue
			const { method, member: calleeMember } = matched
			if (method === 'attachTo' && variable) continue
			acceptedMembers.add(calleeMember)
			if (isAbstract) {
				issues.push({
					code: 'abstractCall',
					node: call,
					compilerTag: 'pluxel:plugin-init',
					message: `abstract class ${className} must not call ${paramName}.${method}()`,
				})
				continue
			}
			const args = getNodeArrayField(call, 'arguments')
			const ref = readIdentifier(args[0])
			if (!ref || !knownRefNames.has(ref) || args.length !== (method === 'optional' ? 1 : 2)) {
				issues.push({
					code: 'invalidRefArg',
					node: call,
					compilerTag: 'pluxel:plugin-ref',
					message: `${className} ${paramName}.${method}() requires a module-level PluginRef${method === 'attachTo' ? ' and one callback' : ''}`,
				})
				continue
			}
			if (method === 'optional') {
				optionals.push({ refName: ref, node: call })
				continue
			}
			const argument = args[1]!
			const setup = unwrapParentheses(argument)
			if (
				!setup ||
				(setup.type !== 'ArrowFunctionExpression' && setup.type !== 'FunctionExpression') ||
				setup.async ||
				setup.generator
			) {
				issues.push({
					code: 'asyncAttachTo',
					node: argument,
					compilerTag: 'pluxel:plugin-ref',
					message: `${className} ${paramName}.attachTo() callback must be synchronous`,
				})
				continue
			}
			const [start, end] = nodeSpan(call)
			const [, callbackEnd] = nodeSpan(argument)
			attachments.push({ refName: ref, start, end, callbackEnd, node: call })
		}
	}

	const checkParamReference = (ident: EstreeNode, parent: EstreeNode | undefined): void => {
		if (parent && isSuperInitCallWithArg(parent, ident)) return
		if (parent?.type === 'MemberExpression' && parent.object === ident) {
			const prop = getStaticPropertyName(parent.property, Boolean(parent.computed))
			if (prop && INIT_RUNTIME_MEMBERS.has(prop)) return
			if (prop === 'optional' || prop === 'attachTo') {
				if (acceptedMembers.has(parent) && parent.optional !== true) return
				if (isAbstract) {
					issues.push({
						code: 'abstractCall',
						node: parent,
						compilerTag: 'pluxel:plugin-init',
						message: `abstract class ${className} must not call ${paramName}.${prop}()`,
					})
					return
				}
				issues.push({
					code: 'nonTopLevelCall',
					node: parent,
					compilerTag: 'pluxel:plugin-ref',
					message: `${className} ${paramName}.${prop}() must be a direct top-level statement in init()${prop === 'optional' ? ' or a direct const initializer' : ''}`,
				})
				return
			}
			issues.push({
				code: 'unsupportedMember',
				node: parent,
				compilerTag: 'pluxel:plugin-init',
				message: `${className} unsupported property access on init parameter ${paramName}`,
			})
			return
		}
		issues.push({
			code: 'escapedParam',
			node: ident,
			compilerTag: 'pluxel:plugin-init',
			message: `${className} init parameter ${paramName} must not be aliased, destructured, or passed to helpers`,
		})
	}

	const visitBindingDefaults = (
		pattern: EstreeNode | null | undefined,
		inNestedFunction: boolean,
	): void => {
		if (!pattern) return
		if (pattern.type === 'AssignmentPattern') {
			visitBindingDefaults(getNodeField(pattern, 'left'), inNestedFunction)
			visitNode(getNodeField(pattern, 'right'), pattern, inNestedFunction)
		} else if (pattern.type === 'ArrayPattern') {
			for (const element of getNodeArrayField(pattern, 'elements')) {
				visitBindingDefaults(element, inNestedFunction)
			}
		} else if (pattern.type === 'ObjectPattern') {
			for (const prop of getNodeArrayField(pattern, 'properties')) {
				if (prop.type === 'RestElement') {
					visitBindingDefaults(getNodeField(prop, 'argument'), inNestedFunction)
				} else {
					if (prop.computed) visitNode(getNodeField(prop, 'key'), prop, inNestedFunction)
					visitBindingDefaults(getNodeField(prop, 'value'), inNestedFunction)
				}
			}
		} else if (pattern.type === 'RestElement') {
			visitBindingDefaults(getNodeField(pattern, 'argument'), inNestedFunction)
		} else if (pattern.type === 'TSParameterProperty') {
			visitBindingDefaults(getNodeField(pattern, 'parameter'), inNestedFunction)
		}
	}

	const visitNode = (
		node: EstreeNode | null | undefined,
		parent: EstreeNode | undefined,
		inNestedFunction: boolean,
	): void => {
		if (!node) return
		if (node.type.startsWith('TS') && !TS_RUNTIME_EXPRESSION_TYPES.has(node.type)) return
		if (node.type === 'Identifier') {
			if (readIdentifier(node) === paramName) checkParamReference(node, parent)
			return
		}
		if (node.type === 'BlockStatement' && node !== body) {
			if (directLexicalBlockBindings(getNodeArrayField(node, 'body')).has(paramName)) return
		} else if (node.type === 'StaticBlock') {
			if (directLexicalBlockBindings(getNodeArrayField(node, 'body')).has(paramName)) return
		} else if (node.type === 'SwitchStatement') {
			visitNode(getNodeField(node, 'discriminant'), node, inNestedFunction)
			const caseStatements = getNodeArrayField(node, 'cases').flatMap((item) =>
				getNodeArrayField(item, 'consequent'),
			)
			if (directLexicalBlockBindings(caseStatements).has(paramName)) return
			for (const switchCase of getNodeArrayField(node, 'cases')) {
				visitNode(switchCase, node, inNestedFunction)
			}
			return
		} else if (node.type === 'CatchClause') {
			if (bindingNames(getNodeField(node, 'param') ?? undefined).has(paramName)) return
			visitNode(getNodeField(node, 'body'), node, inNestedFunction)
			return
		} else if (
			node.type === 'ForStatement' ||
			node.type === 'ForInStatement' ||
			node.type === 'ForOfStatement'
		) {
			const header = getNodeField(node, 'init') ?? getNodeField(node, 'left')
			if (header?.type === 'VariableDeclaration' && header.kind !== 'var') {
				const names = new Set<string>()
				for (const decl of getNodeArrayField(header, 'declarations')) {
					bindingNames(getNodeField(decl, 'id') ?? undefined, names)
				}
				if (names.has(paramName)) return
			}
		} else if (
			node.type === 'FunctionDeclaration' ||
			node.type === 'FunctionExpression' ||
			node.type === 'ArrowFunctionExpression'
		) {
			if (factoryBindings(node).has(paramName)) return
			for (const param of getNodeArrayField(node, 'params')) {
				visitBindingDefaults(param, true)
			}
			visitNode(getNodeField(node, 'body'), node, true)
			return
		} else if (node.type === 'ClassDeclaration' || node.type === 'ClassExpression') {
			visitNode(getNodeField(node, 'superClass'), node, inNestedFunction)
			if (readIdentifier(node.id) === paramName) return
			visitNode(getNodeField(node, 'body'), node, inNestedFunction)
			return
		} else if (node.type === 'VariableDeclaration') {
			if (!inNestedFunction && node.kind === 'var') {
				for (const decl of getNodeArrayField(node, 'declarations')) {
					if (bindingNames(getNodeField(decl, 'id') ?? undefined).has(paramName)) {
						issues.push({
							code: 'redeclaredParam',
							node: decl,
							compilerTag: 'pluxel:plugin-init',
							message: `${className} init parameter ${paramName} must not be redeclared`,
						})
					}
				}
			}
			for (const decl of getNodeArrayField(node, 'declarations')) {
				visitBindingDefaults(getNodeField(decl, 'id'), inNestedFunction)
				visitNode(getNodeField(decl, 'init'), decl, inNestedFunction)
			}
			return
		} else if (node.type === 'MemberExpression') {
			visitNode(getNodeField(node, 'object'), node, inNestedFunction)
			if (node.computed) visitNode(getNodeField(node, 'property'), node, inNestedFunction)
			return
		} else if (node.type === 'Property') {
			if (node.computed) visitNode(getNodeField(node, 'key'), node, inNestedFunction)
			visitNode(getNodeField(node, 'value'), node, inNestedFunction)
			return
		} else if (node.type === 'PropertyDefinition' || node.type === 'MethodDefinition') {
			if (node.computed) visitNode(getNodeField(node, 'key'), node, inNestedFunction)
			visitNode(getNodeField(node, 'value'), node, inNestedFunction)
			return
		} else if (node.type === 'LabeledStatement') {
			visitNode(getNodeField(node, 'body'), node, inNestedFunction)
			return
		} else if (node.type === 'BreakStatement' || node.type === 'ContinueStatement') {
			return
		} else if (node.type === 'ParenthesizedExpression') {
			visitNode(getNodeField(node, 'expression'), parent, inNestedFunction)
			return
		}

		for (const [key, value] of Object.entries(node)) {
			if (SKIPPED_INIT_AST_KEYS.has(key)) continue
			if (Array.isArray(value)) {
				for (const item of value) {
					if (isNodeLike(item)) visitNode(item, node, inNestedFunction)
				}
			} else if (isNodeLike(value)) {
				visitNode(value, node, inNestedFunction)
			}
		}
	}

	visitNode(body, fn, false)
	return { optionals, attachments, issues }
}

export type ConstructorDiIssueCode =
	| 'invalidParam'
	| 'typeOnly'
	| 'namespaceImport'
	| 'unprovable'
	| 'duplicate'

/** Validate single-file constructor DI parameter syntax, import kind, provenance, and duplicate bindings. */
export function validateConstructorDependencies(
	classNode: EstreeNode,
	className: string,
	moduleIndex: ModuleBindings,
	localPluginTypes: ReadonlySet<string>,
): readonly ContractIssue<ConstructorDiIssueCode>[] {
	const body = getNodeField(classNode, 'body')
	if (!body) return []
	const ctor = getNodeArrayField(body, 'body').find(
		(member) => member.type === 'MethodDefinition' && member.kind === 'constructor',
	)
	if (!ctor) return []
	const fn = getNodeField(ctor, 'value')
	if (!fn) return []
	const params = getNodeArrayField(fn, 'params')
	const issues: ContractIssue<ConstructorDiIssueCode>[] = []
	const seen = new Map<string, number>()

	for (let index = 0; index < params.length; index++) {
		const parameter = params[index]!
		const inner =
			parameter.type === 'TSParameterProperty' ? getNodeField(parameter, 'parameter') : parameter
		if (!inner || inner.type !== 'Identifier' || inner.optional === true) {
			issues.push({
				code: 'invalidParam',
				node: parameter,
				compilerTag: 'pluxel:plugin-di',
				message: `${className} constructor parameters must be simple Plugin type references`,
			})
			continue
		}
		const ann = getNodeField(inner, 'typeAnnotation')
		const type = ann?.type === 'TSTypeAnnotation' ? getNodeField(ann, 'typeAnnotation') : ann
		const typeArgs = type ? getNodeField(type, 'typeArguments') : null
		const typeName =
			type?.type === 'TSTypeReference' && !typeArgs ? readIdentifier(type.typeName) : undefined
		if (!typeName) {
			issues.push({
				code: 'invalidParam',
				node: parameter,
				compilerTag: 'pluxel:plugin-di',
				message: `${className} constructor parameters must be simple Plugin type references`,
			})
			continue
		}
		const imported = moduleIndex.imports.get(typeName)
		if (imported) {
			if (imported.namespace) {
				issues.push({
					code: 'namespaceImport',
					node: parameter,
					compilerTag: 'pluxel:plugin-provenance',
					message: `namespace Plugin references are not supported`,
				})
				continue
			}
			if (imported.typeOnly) {
				issues.push({
					code: 'typeOnly',
					node: imported.declaration,
					compilerTag: 'pluxel:plugin-di',
					message: `\`${typeName}\` is a required Plugin constructor dependency and must use a direct value import so package resolution remains mandatory.`,
				})
				continue
			}
		} else if (!localPluginTypes.has(typeName)) {
			issues.push({
				code: 'unprovable',
				node: parameter,
				compilerTag: 'pluxel:plugin-provenance',
				message: `Plugin constructor parameters must be direct imported Plugin references or same-module marked/abstract Plugin references so the toolchain can prove public export provenance.`,
			})
			continue
		}
		const previous = seen.get(typeName)
		if (previous !== undefined) {
			issues.push({
				code: 'duplicate',
				node: parameter,
				compilerTag: 'pluxel:plugin-di',
				message: `plugin_dependency_requirement_duplicate: ${className} constructor parameters ${previous} (${typeName}) and ${index} (${typeName}) resolve to the same Plugin definition; repeated requirements need an explicit stable role and are not supported`,
			})
			continue
		}
		seen.set(typeName, index)
	}
	return issues
}
