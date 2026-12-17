import {
	dollarUseCall,
	findPluxelSpecMembers,
	indexModule,
	inspectPluxelSpecInitializer,
	matchPluxelSpecMemberAccess,
	pluginClassBindings,
	readPlainObjectProperty,
	type Binding,
} from './plugin-ast.ts'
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
	return code.includes('$use') || code.includes('\\')
}

export function configUse(value: unknown): EstreeNode | null {
	return dollarUseCall(value, 'config')
}

export function partUse(value: unknown): EstreeNode | null {
	return dollarUseCall(value, 'part')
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
	classesByName: ReadonlyMap<string, EstreeNode>,
): boolean {
	let schema = unwrapExpression(value)
	const seen = new Set<string>()
	while (schema) {
		if (schema.type === 'Identifier' && typeof schema.name === 'string') {
			const key = `id:${schema.name}`
			if (seen.has(key)) break
			seen.add(key)
			schema = unwrapExpression(constants.get(schema.name))
			continue
		}
		const specAccess = matchPluxelSpecMemberAccess(schema, imports)
		if (specAccess && specAccess.property === 'config') {
			const targetName = getStaticPropertyName(specAccess.target)
			if (targetName) {
				const key = `spec:${targetName}`
				if (seen.has(key)) break
				seen.add(key)
				const cls = classesByName.get(targetName)
				const specMember = cls ? findPluxelSpecMembers(cls, imports)[0] : undefined
				const specValue = specMember ? getNodeField(specMember, 'value') : null
				if (specValue) {
					const inspected = inspectPluxelSpecInitializer(specValue)
					if (!inspected.hasNonConstAs) {
						const prop = readPlainObjectProperty(inspected.expression, 'config')
						if (prop) {
							schema = unwrapExpression(prop)
							continue
						}
					}
				}
			}
		}
		break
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
	const { imports, constants, classes, classSet } = indexModule(program)
	const classesByName = new Map<string, EstreeNode>()
	for (const cls of classes) {
		const name = getStaticPropertyName(cls.id)
		if (name) classesByName.set(name, cls)
	}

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
					message: 'this.$use.config(ObjectSchema) must initialize an instance field.',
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
					message: 'Expected this.$use.config(ObjectSchema) with one schema argument.',
				})
				continue
			}
			if (nonObjectSchema(schema, imports, constants, classesByName))
				issues.push({
					node: schema,
					id: 'nonObject',
					message:
						'this.$use.config(ObjectSchema) requires an object schema. This Valibot factory produces a non-object schema.',
				})
			if (className && target && fieldName)
				fields.push({ className, target, member, fieldName, schema })
		}
		if (calls.size > 1)
			for (const node of calls.keys())
				issues.push({
					node,
					id: 'multiple',
					message: `${className ?? 'Class'} declares ${calls.size} this.$use.config() fields. Each Plugin or PluginPart may declare at most one ObjectSchema.`,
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
			message: 'this.$use.config(ObjectSchema) must directly initialize an instance field.',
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
