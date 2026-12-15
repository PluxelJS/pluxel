import { pluginClassBindings, indexModule, type Binding } from './plugin-ast.ts'
import {
	getNodeArrayField,
	getNodeField,
	getStaticPropertyName,
	unwrapExpression,
	visitAst,
	type VisitorKeys,
	type EstreeNode,
} from './ast.ts'

export function mayUseConfigs(code: string): boolean {
	// Escapes may spell identifiers or static property keys in an otherwise ordinary declaration.
	return code.includes('configs') || code.includes('\\')
}

export function configUse(value: unknown): EstreeNode | null {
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
	value: EstreeNode,
	imports: ReadonlyMap<string, Binding>,
	constants: ReadonlyMap<string, EstreeNode>,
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

export type ConfigIssue = {
	node: EstreeNode
	id: 'topLevel' | 'privateField' | 'nonObject' | 'multiple'
	message: string
}
type ConfigField = {
	className: string
	target: 'plugin' | 'part'
	member: EstreeNode
	fieldName: string
	schema: EstreeNode
}

type ConfigDeclarations = {
	readonly fields: readonly ConfigField[]
	readonly issues: readonly ConfigIssue[]
}

const declarationsByProgram = new WeakMap<EstreeNode, ConfigDeclarations>()
const configFieldsByBody = new WeakMap<
	EstreeNode,
	{
		calls: ReadonlyMap<EstreeNode, EstreeNode>
		names: ReadonlyMap<string, EstreeNode>
	}
>()

/** Class-local config fields, shared by declaration, read and default checks. */
export function configFieldsOf(body: EstreeNode): {
	calls: ReadonlyMap<EstreeNode, EstreeNode>
	names: ReadonlyMap<string, EstreeNode>
} {
	const cached = configFieldsByBody.get(body)
	if (cached) return cached
	const calls = new Map<EstreeNode, EstreeNode>()
	const names = new Map<string, EstreeNode>()
	for (const member of getNodeArrayField(body, 'body')) {
		if (member.type !== 'PropertyDefinition') continue
		const call = configUse(member.value)
		if (!call) continue
		calls.set(member, call)
		const name = getStaticPropertyName(member.key, Boolean(member.computed))
		if (name) names.set(name, member)
	}
	const facts = { calls, names }
	configFieldsByBody.set(body, facts)
	return facts
}

/** Locate a class member's value subtree, excluding its key and decorators. */
export function classValueSite(
	node: EstreeNode,
	ancestors: readonly EstreeNode[],
):
	| {
			owner: EstreeNode
			body: EstreeNode
			member: EstreeNode
			root: EstreeNode
			rootIndex: number
			classIndex: number
	  }
	| undefined {
	for (let index = ancestors.length - 1; index >= 1; index--) {
		const body = ancestors[index]!
		if (body.type === 'ClassDeclaration' || body.type === 'ClassExpression') return undefined
		if (body.type !== 'ClassBody') continue
		const owner = ancestors[index - 1]!
		const member = ancestors[index + 1]
		if (!member) return undefined
		const value = getNodeField(member, 'value')
		const rootIndex = value ? index + 2 : index + 1
		const root = ancestors[rootIndex] ?? node
		if (root !== (value ?? member)) return undefined
		return { owner, body, member, root, rootIndex, classIndex: index - 1 }
	}
	return undefined
}

/** Attach declaration collection to an existing traversal. Commit only after it finishes. */
export function collectConfigDeclarations(program: EstreeNode):
	| {
			result: ConfigDeclarations
			visit?: undefined
			finish?: undefined
	  }
	| {
			result: ConfigDeclarations
			visit(node: EstreeNode, ancestors: readonly EstreeNode[]): void
			finish(): void
	  } {
	const cached = declarationsByProgram.get(program)
	if (cached) return { result: cached }
	const fields: ConfigField[] = []
	const issues: ConfigIssue[] = []
	const result = { fields, issues }
	const { imports, constants, classSet } = indexModule(program)

	function inspectClass(owner: EstreeNode, ancestors: readonly EstreeNode[]) {
		const body = getNodeField(owner, 'body')
		if (!body) return
		const { calls } = configFieldsOf(body)
		if (calls.size === 0) return
		const { marker, part } = pluginClassBindings(program, owner, ancestors)
		const target = marker ? 'plugin' : part ? 'part' : undefined
		const className = getStaticPropertyName(owner.id)
		for (const [member, call] of calls) {
			if (!classSet.has(owner) || !className || !target || owner.abstract || owner.declare)
				issues.push({
					node: call,
					id: 'topLevel',
					message: `${className ?? 'Class'} declares config but is not a concrete @Plugin or PluginPart declared at module top level.`,
				})
			if (member.static)
				issues.push({
					node: member,
					id: 'topLevel',
					message: 'configs.use(ObjectSchema) must initialize an instance field.',
				})
			const fieldName = getStaticPropertyName(member.key, Boolean(member.computed))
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
			const args = getNodeArrayField(call, 'arguments')
			const schema = args[0]
			if (args.length !== 1 || !schema || schema.type === 'SpreadElement') {
				issues.push({
					node: call,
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
		if (calls.size > 1)
			for (const node of calls.keys())
				issues.push({
					node,
					id: 'multiple',
					message: `${className ?? 'Class'} declares ${calls.size} configs.use() fields. Each Plugin or PluginPart may declare at most one ObjectSchema.`,
				})
	}

	function inspectCall(node: EstreeNode, ancestors: readonly EstreeNode[]) {
		if (!configUse(node)) return
		const site = classValueSite(node, ancestors)
		if (!site || configFieldsOf(site.body).calls.get(site.member) === node) return
		for (let index = site.rootIndex; index < ancestors.length; index++) {
			const ancestor = ancestors[index]!
			// Arrows retain the class receiver. A regular local function owns its receiver.
			if (
				ancestor.type === 'FunctionDeclaration' ||
				(ancestor.type === 'FunctionExpression' &&
					!(ancestor === site.root && site.member.type === 'MethodDefinition'))
			)
				return
		}
		const { marker, part, base } = pluginClassBindings(
			program,
			site.owner,
			ancestors.slice(0, site.classIndex),
		)
		if (!marker && !part && !base) return
		issues.push({
			node,
			id: 'topLevel',
			message: 'configs.use(ObjectSchema) must directly initialize an instance field.',
		})
	}

	return {
		result,
		visit(node: EstreeNode, ancestors: readonly EstreeNode[]) {
			if (node.type === 'ClassDeclaration' || node.type === 'ClassExpression')
				inspectClass(node, ancestors)
			else if (node.type === 'CallExpression') inspectCall(node, ancestors)
		},
		finish() {
			declarationsByProgram.set(program, result)
		},
	}
}

/** Structural declaration facts shared by authoring checks, source inspection and config lowering. */
export function analyzeConfigDeclarations(
	program: EstreeNode,
	visitorKeys: VisitorKeys,
): ConfigDeclarations {
	const analysis = collectConfigDeclarations(program)
	if (analysis.visit) {
		const ancestors: EstreeNode[] = []
		const visit = analysis.visit
		visitAst(program, visitorKeys, ancestors, (node) => visit(node, ancestors))
		analysis.finish()
	}
	return analysis.result
}
