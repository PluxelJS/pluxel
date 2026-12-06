import {
	authoringBinding,
	findPluginMarker,
	importsOf,
	topLevelClasses,
} from './plugin-authoring.ts'
import {
	getNodeArrayField,
	getNodeField,
	getStaticPropertyName,
	isNodeLike,
	unwrapExpression,
	walkNode,
} from './workspace/oxlint/shared/ast.ts'
import type { OxNode } from './workspace/oxlint/types.ts'

export function mayUseConfigs(code: string): boolean {
	// Escapes may spell identifiers or static property keys in an otherwise ordinary declaration.
	return code.includes('configs') || code.includes('\\')
}

export function configUse(value: unknown): OxNode | null {
	const call = unwrapExpression(value)
	if (call?.type !== 'CallExpression') return null
	const callee = unwrapExpression(call.callee)
	if (
		callee?.type !== 'MemberExpression' ||
		getStaticPropertyName(callee.property, !!callee.computed) !== 'use'
	)
		return null
	const target = unwrapExpression(callee.object)
	return target?.type === 'MemberExpression' &&
		unwrapExpression(target.object)?.type === 'ThisExpression' &&
		getStaticPropertyName(target.property, !!target.computed) === 'configs'
		? call
		: null
}

// These factories have a definitely non-plain-object input or output. Combinators and
// schemas from other packages retain their own Standard Schema type/runtime contract.
const nonObjectFactories = new Set([
	'array',
	'arrayAsync',
	'bigint',
	'blob',
	'boolean',
	'date',
	'file',
	'function',
	'literal',
	'map',
	'mapAsync',
	'nan',
	'null',
	'number',
	'promise',
	'set',
	'setAsync',
	'string',
	'symbol',
	'tuple',
	'tupleAsync',
	'undefined',
	'void',
])

function nonObjectSchema(
	value: OxNode,
	imports: ReturnType<typeof importsOf>,
	constants: Map<string, OxNode>,
): boolean {
	let schema = unwrapExpression(value)
	const seen = new Set<string>()
	while (
		schema?.type === 'Identifier' &&
		typeof schema.name === 'string' &&
		!seen.has(schema.name)
	) {
		seen.add(schema.name)
		schema = unwrapExpression(constants.get(schema.name))
	}
	if (schema?.type !== 'CallExpression') return false
	const callee = unwrapExpression(schema.callee)
	if (!callee) return false
	const member = callee.type === 'MemberExpression'
	const binding = imports.get(getStaticPropertyName(member ? callee.object : callee) ?? '')
	if (binding?.source !== 'valibot' || binding.typeOnly || binding.namespace !== member)
		return false
	const name = member ? getStaticPropertyName(callee.property, !!callee.computed) : binding.imported
	return name !== null && nonObjectFactories.has(name)
}

type ConfigIssue = {
	node: OxNode
	id: 'topLevel' | 'privateField' | 'nonObject' | 'multiple'
	message: string
}
type ConfigField = {
	className: string
	target: 'plugin' | 'part'
	member: OxNode
	fieldName: string
	schema: OxNode
}

/** Structural declaration facts shared by Oxlint, source inspection and config lowering. */
export function analyzeConfigDeclarations(
	program: OxNode,
	visitorKeys: Readonly<Record<string, readonly string[]>>,
) {
	const imports = importsOf(program)
	const topLevel = new Set(topLevelClasses(program))
	const constants = new Map<string, OxNode>()
	for (const statement of getNodeArrayField(program, 'body')) {
		const decl =
			statement.type === 'ExportNamedDeclaration'
				? getNodeField(statement, 'declaration')
				: statement
		if (decl?.type !== 'VariableDeclaration' || decl.kind !== 'const') continue
		for (const item of getNodeArrayField(decl, 'declarations')) {
			const name = getStaticPropertyName(item.id)
			if (name && isNodeLike(item.init)) constants.set(name, item.init)
		}
	}

	const fields: ConfigField[] = []
	const issues: ConfigIssue[] = []
	walkNode(program, visitorKeys, (owner) => {
		if (owner.type !== 'ClassDeclaration' && owner.type !== 'ClassExpression') return
		const className = getStaticPropertyName(owner.id)
		const body = getNodeField(owner, 'body')
		if (!body) return
		const base = getNodeField(owner, 'superClass')
		const target = findPluginMarker(owner, imports)
			? 'plugin'
			: authoringBinding(base, 'PluginPart', imports)
				? 'part'
				: undefined
		const frameworkClass = target || authoringBinding(base, 'BasePlugin', imports)
		const declared: OxNode[] = []
		for (const member of getNodeArrayField(body, 'body')) {
			const field = member.type === 'PropertyDefinition'
			const direct = field && configUse(member.value)
			const root = getNodeField(member, 'value') ?? member
			if (frameworkClass) {
				walkNode(root, visitorKeys, (node): false | void => {
					// Arrows retain the class receiver. Nested classes and ordinary functions own theirs.
					if (
						node.type === 'ClassExpression' ||
						node.type === 'ClassDeclaration' ||
						node.type === 'FunctionDeclaration' ||
						(node.type === 'FunctionExpression' &&
							!(node === root && member.type === 'MethodDefinition'))
					)
						return false
					if (node !== direct && node.type === 'CallExpression' && configUse(node))
						issues.push({
							node,
							id: 'topLevel',
							message: 'configs.use(ObjectSchema) must directly initialize an instance field.',
						})
				})
			}
			if (!direct) continue
			declared.push(member)
			if (!topLevel.has(owner) || !className || !target || owner.abstract || owner.declare) {
				issues.push({
					node: direct,
					id: 'topLevel',
					message: `${className ?? 'Class'} declares config but is not a concrete @Plugin or PluginPart declared at module top level.`,
				})
			}
			if (member.static)
				issues.push({
					node: member,
					id: 'topLevel',
					message: 'configs.use(ObjectSchema) must initialize an instance field.',
				})
			const fieldName = getStaticPropertyName(member.key, !!member.computed)
			if (getNodeField(member, 'key')?.type === 'PrivateIdentifier')
				issues.push({
					node: member,
					id: 'privateField',
					message:
						'The config field must not use #private syntax. Use an assignable instance field.',
				})
			else if (!fieldName)
				issues.push({
					node: member,
					id: 'topLevel',
					message: 'The config field name must be static.',
				})
			const args = getNodeArrayField(direct, 'arguments')
			const schema = args[0]
			if (args.length !== 1 || !schema || schema.type === 'SpreadElement') {
				issues.push({
					node: direct,
					id: 'nonObject',
					message: 'Expected configs.use(ObjectSchema) with one schema argument.',
				})
				continue
			}
			if (nonObjectSchema(schema, imports, constants))
				issues.push({
					node: schema,
					id: 'nonObject',
					message:
						'configs.use(ObjectSchema) requires an object schema. This Valibot factory produces a non-object schema.',
				})
			if (className && target && fieldName)
				fields.push({ className, target, member, fieldName, schema })
		}
		if (declared.length > 1)
			for (const node of declared)
				issues.push({
					node,
					id: 'multiple',
					message: `${className ?? 'Class'} declares ${declared.length} configs.use() fields. Each Plugin or PluginPart may declare at most one ObjectSchema.`,
				})
	})
	return { fields, issues }
}
