import type { Program } from 'oxc-parser'
import {
	parsePluginDefinitionAddress,
	parsePluginNodeAddress,
	type PluginDefinitionAddress,
	type PluginNodeAddress,
} from '@pluxel/core'
import { readForkId } from '@pluxel/core/toolchain'
import { HOST_APP_SOURCES, PORTABLE_HOST_APP_SOURCES } from '../application-ast.ts'
import { validateVaultKey } from '@pluxel/core/internal'
import { projectRawInput, type RawInputProjectionFailureKind, type FormSchema } from 'valibot-form'
import * as v from 'valibot'
import {
	collectConfigSchemaModule,
	type ConfigSchemaSourceResolver,
	type ConfigSourceSymbol,
} from '../config-schema.ts'
import {
	astChildren,
	bindingNames,
	blockBindings,
	factoryBindings,
	isFunctionOrClass,
} from '../config-scope.ts'
import { type AstNode, readIdentifier, readLiteralString } from '../ast.ts'
import {
	renderStaticConfigEnvironmentExample,
	type StaticConfigEnvironmentTarget,
} from './example.ts'
import { projectStaticConfigInput } from './schema.ts'

type DeclarationErrorCode =
	| 'invalid_declaration'
	| 'unsupported_expression'
	| 'unresolved_symbol'
	| 'literal_secret_in_config'

type DeclarationError<Code = DeclarationErrorCode> = (
	message: string,
	detail?: {
		code?: Code
		node?: AstNode
		file?: string
	},
) => never

const ENVIRONMENT_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

export type { StaticConfigEnvironmentTarget } from './example.ts'
export { renderStaticConfigEnvironmentExample } from './example.ts'

export type StaticRuntimeDeclarationFacts = Readonly<{
	hasSources: boolean
	name?: string
	/** Exact constructor bindings in the validated immutable application catalog. */
	plugins?: readonly ConfigSourceSymbol[]
	targets: readonly StaticConfigEnvironmentTarget[]
	environmentExample?: string
}>

export type StaticRuntimeDeclarationParserOptions = {
	ast: Program
	/** Production requires the immutable static catalog declaration contract. */
	requireStaticPlugins?: boolean
	code: string
	id: string
	sourceResolver: ConfigSchemaSourceResolver
	error: DeclarationError<DeclarationErrorCode | RawInputProjectionFailureKind>
}

/**
 * Parses the canonical static entry without importing or evaluating it.
 *
 * Both standalone and modules emit environment templates from the same node declarations.
 * Schema projection follows each mapping to its original Valibot input declaration.
 */
export async function parseStaticRuntimeDeclaration(
	options: StaticRuntimeDeclarationParserOptions,
): Promise<StaticRuntimeDeclarationFacts> {
	const { ast, code, id, sourceResolver, error } = options
	const declaration = readApplicationDeclaration({ ast, code, id, error })
	const { fields } = declaration
	const nodes = await readApplicationNodes({
		...declaration,
		sourceResolver,
		error,
		checkImmutable: options.requireStaticPlugins,
	})
	const sourceExpression = fields.get('sources')?.value
	const sources = sourceExpression && unwrapExpression(sourceExpression)
	const hasSources =
		sources !== undefined &&
		(sources.type !== 'ArrayExpression' || arrayOf(sources.elements).length > 0)
	const name = readLiteralString(fields.get('name')?.value)
	const catalog: ConfigSourceSymbol[] = []
	const targets: StaticConfigEnvironmentTarget[] = []
	const owners = new Map<AstNode, ApplicationNodeOwner>()
	const seenDefinitions = new Map<string, string>()
	const seenForks = new Map<string, string>()
	const pluginForkNodes: Array<{ key: string; node: ApplicationNode }> = []
	for (const node of nodes) {
		const { module, forkId } = node
		const file = module.id
		const isStaticPlugin = Boolean(options.requireStaticPlugins && node.role === 'plugins')
		const inputs = await readApplicationInputs(node, sourceResolver, error)
		if (!isStaticPlugin && inputs.length === 0) continue
		const owner =
			owners.get(node.selector) ?? (await resolveApplicationNodeOwner(node, sourceResolver, error))
		owners.set(node.selector, owner)
		if (isStaticPlugin && owner.kind === 'symbol') {
			const key = sourceSymbolKey(owner.symbol)
			if (forkId === undefined) {
				const previous = seenDefinitions.get(key)
				if (previous)
					error(
						`[static-application] ${file} ${node.label} repeats the Plugin declaration in ${previous}`,
						{
							code: 'invalid_declaration',
							node: node.selector,
							file,
						},
					)
				seenDefinitions.set(key, node.label)
				catalog.push(owner.symbol)
			} else {
				const forkKey = `${key}\0${forkId}`
				const previous = seenForks.get(forkKey)
				if (previous)
					error(
						`[static-application] ${file} ${node.label} repeats fork ${JSON.stringify(forkId)} declared in ${previous}`,
						{
							code: 'invalid_declaration',
							node: node.selector,
							file,
						},
					)
				seenForks.set(forkKey, node.label)
				pluginForkNodes.push({ key, node })
			}
		}
		for (const input of inputs) {
			const { path, kind } = input
			if (kind === 'vault') {
				try {
					validateVaultKey(path[0]!)
				} catch {
					error(`[static-application] ${file} invalid Vault key`, { node: input.node, file })
				}
			}
			const configDecl =
				kind === 'config' && owner.kind !== 'literal'
					? await sourceResolver.configDeclaration(owner.symbol, path, module)
					: undefined
			const at = configPathLabel(path)
			if (input.source === 'literal' || input.source === 'code') {
				if (kind === 'vault') continue
				if (!configDecl) continue
				const projection = await projectStaticConfigInput(sourceResolver, configDecl, {
					path: configDecl.path,
					inspectSecret: true,
				})
				if (projection.ok && projection.secret && input.source === 'literal')
					error(
						`Literal secret at ${at} is not allowed in code configuration; provide it via fromEnv(), fromFile(), or inlineSecret().`,
						{
							code: 'literal_secret_in_config',
							node: input.node,
							file,
						},
					)
				if (projection.ok && !projection.secret && input.source === 'code')
					error(`[static-application] inlineSecret() requires a secret() path at ${at}`, {
						node: input.node,
						file,
					})
				continue
			}
			if (kind === 'config' && !configDecl && path.length > 0 && owner.kind !== 'literal')
				error(
					`[static-application] ${file} ${node.label} cannot resolve this.$use.config() at ${at}`,
					{
						node: input.node,
						file,
					},
				)
			const projection =
				configDecl && path.length > 0
					? await projectStaticConfigInput(sourceResolver, configDecl, { path: configDecl.path })
					: projectRawInput((input.format === 'json' ? v.unknown() : v.string()) as FormSchema)
			if (projection.ok === false && input.format !== 'binary') {
				const origin = 'origin' in projection ? projection.origin : { module, node: input.node }
				error(
					`[static-application] ${sourceRange(module, input.node)} cannot bind ${input.name} at ${at} [${projection.kind}] at ${sourceRange(origin.module, origin.node)}: ${projection.reason}`,
					{
						code: projection.kind,
						node: origin.node,
						file: origin.module.id,
					},
				)
			}
			if (input.source !== 'env' || projection.ok === false) continue
			const transport =
				input.format === 'text' ? 'string' : input.format === 'json' ? 'json' : projection.transport
			targets.push(
				Object.freeze({
					environmentName: input.name!,
					pluginName: owner.name,
					...(forkId === undefined ? {} : { forkId }),
					schemaName: configDecl ? (readIdentifier(configDecl.node) ?? owner.name) : owner.name,
					kind,
					path,
					projection: { ...projection, transport },
				}),
			)
		}
	}
	for (const { key, node } of pluginForkNodes) {
		if (!seenDefinitions.has(key)) {
			error(
				`[static-application] ${node.module.id} ${node.label} declares fork ${JSON.stringify(node.forkId)} without registering its default Plugin node in plugins`,
				{
					code: 'invalid_declaration',
					node: node.selector,
					file: node.module.id,
				},
			)
		}
	}
	assertCompatibleFanout(targets, id, error)
	const frozenTargets = Object.freeze(targets)
	return Object.freeze({
		...(name === undefined ? {} : { name }),
		...(options.requireStaticPlugins ? { plugins: Object.freeze(catalog) } : {}),
		hasSources,
		targets: frozenTargets,
		...(targets.length > 0
			? { environmentExample: renderStaticConfigEnvironmentExample(frozenTargets) }
			: {}),
	})
}

type ObjectFields = ReturnType<typeof directObjectProperties>
type SchemaModule = ReturnType<typeof collectConfigSchemaModule>
export type ApplicationNode = Readonly<{
	role: 'plugins' | 'externalPlugins'
	module: SchemaModule
	label: string
	selector: AstNode
	fields: ObjectFields
	forkId?: string
}>

type ApplicationNodeOwner = Readonly<
	| { name: string; kind: 'symbol' | 'reference'; symbol: ConfigSourceSymbol }
	| { name: string; kind: 'literal'; definition: PluginDefinitionAddress }
>

type MatchedForkCall = Readonly<{
	target: AstNode
	args: AstNode[]
	call: AstNode
}>

function matchMemberCall(raw: AstNode, methodName: string): MatchedForkCall | undefined {
	const node = unwrapExpression(raw)
	if (node.type !== 'CallExpression' || node.optional === true) return undefined
	const callee = unwrapExpression(node.callee as AstNode)
	if (callee.type !== 'MemberExpression' || callee.computed === true || callee.optional === true)
		return undefined
	if (readIdentifier(callee.property) !== methodName) return undefined
	return {
		target: unwrapExpression(callee.object as AstNode),
		args: arrayOf(node.arguments) as AstNode[],
		call: node,
	}
}

function collectFactoryTargetAliases(factory: AstNode): Map<string, AstNode> {
	const aliases = new Map<string, AstNode>()
	const body = unwrapExpression(factory.body as AstNode)
	if (body.type !== 'BlockStatement') return aliases
	for (const rawStmt of arrayOf(body.body)) {
		const stmt = rawStmt as AstNode
		if (stmt.type !== 'VariableDeclaration' || stmt.kind !== 'const') continue
		for (const rawDecl of arrayOf(stmt.declarations)) {
			const decl = rawDecl as AstNode
			const name = readIdentifier(decl.id)
			const init = decl.init as AstNode | undefined
			if (!name || !init) continue
			const expr = unwrapExpression(init)
			if (matchMemberCall(expr, 'fork') || matchMemberCall(expr, 'nodeAddress')) {
				aliases.set(name, expr)
			}
		}
	}
	return aliases
}

function readForkIdArgument(
	args: readonly AstNode[],
	node: AstNode,
	label: string,
	file: string,
	error: DeclarationError,
): string {
	const arg = args.length === 1 ? args[0] : undefined
	if (!arg || arg.type === 'SpreadElement') {
		error(`[static-application] ${file} ${label} fork() requires a single literal fork id`, {
			code: 'unsupported_expression',
			node,
			file,
		})
	}
	const forkId = readLiteralString(unwrapExpression(arg))
	if (!forkId) {
		error(`[static-application] ${file} ${label} fork() requires a non-empty literal fork id`, {
			code: 'unsupported_expression',
			node: arg,
			file,
		})
	}
	try {
		return readForkId(forkId)
	} catch (cause) {
		error(
			`[static-application] ${file} ${label} ${cause instanceof Error ? cause.message : String(cause)}`,
			{ code: 'invalid_declaration', node: arg, file },
		)
	}
}

function resolveAliasedTarget(
	raw: AstNode,
	factoryAliases: ReadonlyMap<string, AstNode>,
	module: SchemaModule,
): AstNode {
	const unwrapped = unwrapExpression(raw)
	if (unwrapped.type !== 'Identifier') return unwrapped
	const name = readIdentifier(unwrapped)
	if (!name) return unwrapped
	const factoryAlias = factoryAliases.get(name)
	if (factoryAlias) return factoryAlias
	if (!module.mutableBindings.has(name)) {
		const decl = module.declarations.get(name)
		if (decl) {
			const expr = unwrapExpression(decl)
			if (matchMemberCall(expr, 'fork') || matchMemberCall(expr, 'nodeAddress')) return expr
		}
	}
	return unwrapped
}

function parseLiteralNodeAddress(
	target: AstNode,
	label: string,
	file: string,
	error: DeclarationError,
): PluginNodeAddress {
	const record = (expression: AstNode, at: string): Record<string, unknown> =>
		Object.fromEntries(
			[...directObjectProperties(expression, at, file, error)].map(([key, { value }]) => {
				const unwrapped = unwrapExpression(value)
				return [
					key,
					(key === 'definition' || key === 'entry') && unwrapped.type === 'ObjectExpression'
						? record(unwrapped, `${at}.${key}`)
						: readLiteralString(unwrapped),
				]
			}),
		)
	try {
		return parsePluginNodeAddress(record(target, label))
	} catch (failure) {
		error(
			`[static-application] ${file} ${label} has an invalid literal PluginNodeAddress: ${String(failure)}`,
			{
				code: 'invalid_declaration',
				node: target,
				file,
			},
		)
	}
}

function unwrapPluginTarget(
	rawSelector: AstNode,
	label: string,
	file: string,
	factoryAliases: ReadonlyMap<string, AstNode>,
	module: SchemaModule,
	error: DeclarationError,
): { selector: AstNode; forkId?: string } {
	const target = resolveAliasedTarget(rawSelector, factoryAliases, module)
	const fork = matchMemberCall(target, 'fork')
	if (!fork) return { selector: target }
	const forkId = readForkIdArgument(fork.args, fork.call, label, file, error)
	if (fork.target.type !== 'Identifier') {
		error(
			`[static-application] ${file} ${label} fork() receiver must be a direct Plugin identifier`,
			{
				code: 'unsupported_expression',
				node: fork.target,
				file,
			},
		)
	}
	return { selector: fork.target, forkId }
}

function unwrapExternalTarget(
	rawTarget: AstNode,
	label: string,
	file: string,
	factoryAliases: ReadonlyMap<string, AstNode>,
	module: SchemaModule,
	error: DeclarationError,
): { selector: AstNode; forkId?: string } {
	const target = resolveAliasedTarget(rawTarget, factoryAliases, module)
	if (target.type === 'ObjectExpression') {
		const address = parseLiteralNodeAddress(target, `${label}.target`, file, error)
		return {
			selector: target,
			...(address.variant === 'fork' ? { forkId: address.forkId } : {}),
		}
	}
	if (target.type === 'CallExpression' && target.optional !== true) {
		if (coreHelper(module, target) === 'resolvePluginNodeAddress') {
			const args = directCallArguments(target, 'resolvePluginNodeAddress', file, error)
			if (args.length !== 1 || !args[0]) {
				error(
					`[static-application] ${file} ${label}.target resolvePluginNodeAddress() requires one argument`,
					{ code: 'invalid_declaration', node: target, file },
				)
			}
			return unwrapExternalTarget(args[0], label, file, factoryAliases, module, error)
		}
		const nodeAddr = matchMemberCall(target, 'nodeAddress')
		if (nodeAddr) {
			if (nodeAddr.args.length === 0) {
				const inner = resolveAliasedTarget(nodeAddr.target, factoryAliases, module)
				const innerFork = matchMemberCall(inner, 'fork')
				if (innerFork) {
					const forkId = readForkIdArgument(
						innerFork.args,
						innerFork.call,
						`${label}.target`,
						file,
						error,
					)
					return { selector: innerFork.target, forkId }
				}
				return { selector: target }
			}
			if (nodeAddr.args.length === 1) {
				const forkId = readForkIdArgument(nodeAddr.args, target, `${label}.target`, file, error)
				return { selector: target, forkId }
			}
			error(
				`[static-application] ${file} ${label}.target nodeAddress() expects 0 or 1 literal fork id argument`,
				{ code: 'invalid_declaration', node: target, file },
			)
		}
		const fork = matchMemberCall(target, 'fork')
		if (fork) {
			const forkId = readForkIdArgument(fork.args, fork.call, `${label}.target`, file, error)
			return { selector: target, forkId }
		}
	}
	return { selector: target }
}

/** Read the default and fork declarations using the lexical scope of each array. */
export async function readApplicationNodes({
	module,
	factory,
	fields,
	sourceResolver,
	error,
	recover,
	checkImmutable,
}: {
	module: SchemaModule
	factory: AstNode
	fields: ObjectFields
	sourceResolver: ConfigSchemaSourceResolver
	error: DeclarationError
	recover?(failure: unknown, file: string, node: AstNode): void
	checkImmutable?: boolean
}): Promise<ApplicationNode[]> {
	const nodes: ApplicationNode[] = []
	const factoryAliases = collectFactoryTargetAliases(factory)
	for (const role of ['plugins', 'externalPlugins'] as const) {
		const expression = fields.get(role)?.value
		if (!expression) continue
		try {
			const array = await sourceResolver.resolveArray(module, expression)
			if (!array)
				error(
					`[static-application] ${module.id} ${role} must statically resolve to a declaration array; conditional or computed arrays are outside the static deployment contract`,
					{ code: 'unsupported_expression', node: expression, file: module.id },
				)
			if (checkImmutable) assertDeclarationsNotMutated(factory, expression, role, module.id, error)
			const file = array.module.id
			const activeAliases = array.module === module ? factoryAliases : new Map<string, AstNode>()
			for (const [index, raw] of arrayOf(array.node.elements).entries()) {
				const label = `${role}[${index}]`
				if (!raw || (raw as AstNode).type === 'SpreadElement') {
					error(`[static-application] ${file} ${label} does not allow holes or spread elements`, {
						code: 'unsupported_expression',
						node: (raw as AstNode | null) ?? array.node,
						file,
					})
				}
				const item = unwrapExpression(raw as AstNode)
				try {
					let entryFields: ObjectFields
					let selector: AstNode | undefined
					let forkId: string | undefined
					if (role === 'plugins') {
						const helper = item.type === 'CallExpression' && hostHelper(array.module, item)
						let rawSelector: AstNode | undefined
						if (helper === 'plugin') {
							const args = directCallArguments(item, helper, file, error)
							if (args.length === 0 || args.length > 2) {
								error(`[static-application] ${file} ${label} plugin() expects 1 or 2 arguments`, {
									code: 'invalid_declaration',
									node: item,
									file,
								})
							}
							rawSelector = args[0]
							const options = args[1] && unwrapExpression(args[1])
							entryFields =
								options && readIdentifier(options) !== 'undefined'
									? directObjectProperties(options, label, file, error)
									: new Map()
							const nestedForks = entryFields.get('forks')
							if (nestedForks) {
								error(
									`[static-application] ${file} ${label}.forks is not supported; declare fork entries directly in plugins using plugin(Plugin.fork('id'), options) or Plugin.fork('id')`,
									{ code: 'invalid_declaration', node: nestedForks, file },
								)
							}
						} else if (item.type === 'Identifier' || matchMemberCall(item, 'fork')) {
							rawSelector = item
							entryFields = new Map()
						} else {
							error(
								`[static-application] ${file} ${label} must be a Plugin class, Plugin.fork(id), or plugin(target, options)`,
								{ code: 'unsupported_expression', node: item, file },
							)
						}
						if (!rawSelector)
							error(`[static-application] ${file} ${label} requires a Plugin selector`, {
								code: 'invalid_declaration',
								node: item,
								file,
							})
						const unwrapped = unwrapPluginTarget(
							rawSelector,
							label,
							file,
							activeAliases,
							array.module,
							error,
						)
						selector = unwrapped.selector
						forkId = unwrapped.forkId
					} else {
						entryFields = directObjectProperties(item, label, file, error)
						const legacyDefinition = entryFields.get('definition')
						if (legacyDefinition) {
							error(
								`[static-application] ${file} ${label}.definition is not supported; use target instead`,
								{ code: 'invalid_declaration', node: legacyDefinition, file },
							)
						}
						const nestedForks = entryFields.get('forks')
						if (nestedForks) {
							error(
								`[static-application] ${file} ${label}.forks is not supported; declare fork entries flat in externalPlugins with target`,
								{ code: 'invalid_declaration', node: nestedForks, file },
							)
						}
						const rawTarget = entryFields.get('target')?.value
						if (!rawTarget)
							error(`[static-application] ${file} ${label} requires a target`, {
								code: 'invalid_declaration',
								node: item,
								file,
							})
						const unwrapped = unwrapExternalTarget(
							rawTarget,
							label,
							file,
							activeAliases,
							array.module,
							error,
						)
						selector = unwrapped.selector
						forkId = unwrapped.forkId
					}
					nodes.push({
						role,
						module: array.module,
						label,
						selector,
						fields: entryFields,
						...(forkId === undefined ? {} : { forkId }),
					})
				} catch (failure) {
					if (!recover) throw failure
					recover(failure, file, item)
				}
			}
		} catch (failure) {
			if (!recover) throw failure
			recover(failure, module.id, expression)
		}
	}
	return nodes
}

const CORE_ENTRIES = new Set(['@pluxel/core', '@pluxel/core/internal/test'])

function coreHelper(module: SchemaModule, call: AstNode): string | undefined {
	const callee = unwrapExpression(call.callee as AstNode)
	const name = readIdentifier(callee)
	const binding = name && module.imports.get(name)
	if (binding && !binding.namespace && CORE_ENTRIES.has(binding.source)) return binding.imported
	if (callee.type === 'MemberExpression' && !callee.computed) {
		const receiver = readIdentifier(callee.object)
		const namespace = receiver && module.imports.get(receiver)
		if (namespace?.namespace && CORE_ENTRIES.has(namespace.source))
			return readIdentifier(callee.property)
	}
	return undefined
}

function pluginRefTargetType(module: SchemaModule, name: string): string | undefined {
	if (module.mutableBindings.has(name)) return undefined
	const init = module.declarations.get(name)
	if (!init) return undefined
	const call = unwrapExpression(init)
	if (call.type !== 'CallExpression' || coreHelper(module, call) !== 'definePluginRef')
		return undefined
	if (arrayOf(call.arguments).length > 0) return undefined
	const params = arrayOf((call.typeArguments as AstNode | undefined)?.params)
	if (params.length !== 1) return undefined
	const typeNode = params[0] as AstNode | undefined
	if (typeNode?.type !== 'TSTypeReference' || typeNode.typeArguments) return undefined
	return readIdentifier(typeNode.typeName)
}

function packageNameOf(source: string): string {
	const clean = source.split(/[?#]/, 1)[0] ?? source
	const parts = clean.split('/')
	return clean.startsWith('@') ? `${parts[0]}/${parts[1]}` : parts[0]!
}

function isBareSpecifier(source: string): boolean {
	return !source.startsWith('.') && !source.startsWith('/') && !source.startsWith('\0')
}

export async function resolveApplicationNodeOwner(
	node: ApplicationNode,
	sourceResolver: ConfigSchemaSourceResolver,
	error: DeclarationError,
): Promise<ApplicationNodeOwner> {
	const { module, label } = node
	const file = module.id
	const selector = unwrapExpression(node.selector)

	if (node.role === 'externalPlugins') {
		return resolveExternalNodeTarget(selector, module, label, file, sourceResolver, error)
	}

	const name = readIdentifier(selector)
	if (!name)
		error(`[static-application] ${file} ${label} must use a direct Plugin identifier`, {
			code: 'unsupported_expression',
			node: selector,
			file,
		})
	const symbol = await sourceResolver.resolveSymbol(module, selector)
	if (!symbol)
		error(`[static-application] ${file} cannot resolve ${label} Plugin ${name}`, {
			code: 'unresolved_symbol',
			node: selector,
			file,
		})
	return { name, kind: 'symbol', symbol }
}

async function resolveExternalNodeTarget(
	rawTarget: AstNode,
	module: SchemaModule,
	label: string,
	file: string,
	sourceResolver: ConfigSchemaSourceResolver,
	error: DeclarationError,
	allowRef = false,
): Promise<ApplicationNodeOwner> {
	const target = unwrapExpression(rawTarget)
	if (target.type === 'ObjectExpression') {
		const address = parseLiteralNodeAddress(target, `${label}.target`, file, error)
		return { name: address.definition.exportName, kind: 'literal', definition: address.definition }
	}

	if (target.type === 'CallExpression' && target.optional !== true) {
		if (coreHelper(module, target) === 'resolvePluginNodeAddress') {
			const args = directCallArguments(target, 'resolvePluginNodeAddress', file, error)
			if (args.length !== 1 || !args[0]) {
				error(
					`[static-application] ${file} ${label}.target resolvePluginNodeAddress() requires one argument`,
					{ code: 'invalid_declaration', node: target, file },
				)
			}
			return resolveExternalNodeTarget(args[0], module, label, file, sourceResolver, error, false)
		}
		const nodeAddr = matchMemberCall(target, 'nodeAddress')
		if (nodeAddr && (nodeAddr.args.length === 0 || nodeAddr.args.length === 1)) {
			if (nodeAddr.args.length === 1) {
				readForkIdArgument(nodeAddr.args, target, `${label}.target`, file, error)
			}
			return resolveExternalNodeTarget(
				nodeAddr.target,
				module,
				label,
				file,
				sourceResolver,
				error,
				true,
			)
		}
		const fork = matchMemberCall(target, 'fork')
		if (fork) {
			readForkIdArgument(fork.args, fork.call, `${label}.target`, file, error)
			return resolveExternalNodeTarget(
				fork.target,
				module,
				label,
				file,
				sourceResolver,
				error,
				false,
			)
		}
		error(
			`[static-application] ${file} ${label}.target must be a Plugin node target (Ref.nodeAddress(forkId?), Descriptor, Descriptor.fork(id), Plugin, Plugin.fork(id), or PluginNodeAddress)`,
			{
				code: 'unsupported_expression',
				node: target,
				file,
			},
		)
	}

	const name = readIdentifier(target)
	if (!name) {
		error(
			`[static-application] ${file} ${label}.target must be a Plugin node target (Ref.nodeAddress(forkId?), Descriptor, Descriptor.fork(id), Plugin, Plugin.fork(id), or PluginNodeAddress)`,
			{
				code: 'unsupported_expression',
				node: target,
				file,
			},
		)
	}

	const refTarget = pluginRefTargetType(module, name)
	if (refTarget) {
		if (!allowRef) {
			error(
				`[static-application] ${file} ${label}.target cannot pass PluginRef ${name} directly; call ${name}.nodeAddress() or ${name}.nodeAddress(forkId)`,
				{
					code: 'invalid_declaration',
					node: target,
					file,
				},
			)
		}
		if (module.classes.has(refTarget)) {
			return {
				name: refTarget,
				kind: 'reference',
				symbol: { moduleId: module.id, local: refTarget },
			}
		}
		const symbol = await sourceResolver.resolveTypeSymbol(module, refTarget)
		if (symbol) return { name: refTarget, kind: 'reference', symbol }
		const binding = module.typeImports.get(refTarget) ?? module.imports.get(refTarget)
		if (binding && !binding.namespace && isBareSpecifier(binding.source)) {
			const packageName = packageNameOf(binding.source)
			const definition = parsePluginDefinitionAddress({
				entry:
					binding.source === packageName
						? { kind: 'package-root', packageName }
						: {
								kind: 'package-subpath',
								packageName,
								subpath: `.${binding.source.slice(packageName.length)}`,
							},
				exportName: binding.imported,
			})
			return { name: definition.exportName, kind: 'literal', definition }
		}
		error(`[static-application] ${file} cannot resolve ${label} PluginRef target ${refTarget}`, {
			code: 'unresolved_symbol',
			node: target,
			file,
		})
	}

	const symbol = await sourceResolver.resolveSymbol(module, target)
	if (!symbol) {
		error(`[static-application] ${file} cannot resolve ${label} Plugin ${name}`, {
			code: 'unresolved_symbol',
			node: target,
			file,
		})
	}
	return { name, kind: 'reference', symbol }
}

const HOST_ENTRIES = new Set(['@pluxel/host/bindings', ...HOST_APP_SOURCES])

function isApplicationDefinitionHelper(source: string, imported: string | undefined): boolean {
	if (source === '@pluxel/host') return imported === 'defineHostApplication'
	if (PORTABLE_HOST_APP_SOURCES.has(source)) return imported === 'defineApplication'
	return false
}

function resolveApplicationCallHelper(
	module: SchemaModule,
	call: AstNode,
): 'defineHostApplication' | 'defineApplication' | undefined {
	if (call.type !== 'CallExpression' || call.optional === true) return undefined
	const callee = unwrapExpression(call.callee as AstNode)
	if (callee.type === 'Identifier') {
		const local = readIdentifier(callee)
		const binding = local ? module.imports.get(local) : undefined
		if (!binding || binding.namespace) return undefined
		return isApplicationDefinitionHelper(binding.source, binding.imported)
			? (binding.imported as 'defineHostApplication' | 'defineApplication')
			: undefined
	}
	if (callee.type === 'MemberExpression' && !callee.computed && !callee.optional) {
		const receiver = readIdentifier(unwrapExpression(callee.object as AstNode))
		const binding = receiver ? module.imports.get(receiver) : undefined
		const prop = readIdentifier(callee.property)
		if (!binding || !binding.namespace) return undefined
		return isApplicationDefinitionHelper(binding.source, prop)
			? (prop as 'defineHostApplication' | 'defineApplication')
			: undefined
	}
	return undefined
}

function readHostHelper(source: string, name: string | undefined): string | undefined {
	if (!HOST_ENTRIES.has(source)) return undefined
	return name
}

function hostHelper(module: SchemaModule, call: AstNode): string | undefined {
	const callee = call.callee as AstNode
	const name = readIdentifier(callee)
	const binding = name && module.imports.get(name)
	if (binding && !binding.namespace) return readHostHelper(binding.source, binding.imported)
	if (callee?.type === 'MemberExpression' && !callee.computed) {
		const receiver = readIdentifier(callee.object)
		const namespace = receiver && module.imports.get(receiver)
		if (namespace?.namespace)
			return readHostHelper(namespace.source, readIdentifier(callee.property))
	}
	return undefined
}

type ApplicationInput = Readonly<{
	kind: 'config' | 'vault'
	path: readonly string[]
	source: 'env' | 'file' | 'code' | 'literal'
	node: AstNode
	name?: string
	format?: 'json' | 'text' | 'binary'
}>
function configPathLabel(path: readonly string[]): string {
	return path.length > 0 ? path.join('.') : '<config>'
}

/** Read explicit input sources and literal paths in the same declaration inspected by the Host. */
export async function readApplicationInputs(
	node: ApplicationNode,
	resolver: ConfigSchemaSourceResolver,
	error: DeclarationError,
	recover?: (error: unknown, node: AstNode) => void,
): Promise<ApplicationInput[]> {
	const found: ApplicationInput[] = []
	const active = new Set<AstNode>()
	async function visit(
		kind: 'config' | 'vault',
		path: readonly string[],
		ref: { node: AstNode; module: SchemaModule },
	) {
		const resolved = await resolver.resolveValue(ref)
		const source = resolved?.kind === 'expression' ? resolved : ref
		const expression = unwrapExpression(source.node)
		const file = source.module.id
		if (active.has(expression)) return
		active.add(expression)
		try {
			const helper =
				expression.type === 'CallExpression' ? hostHelper(source.module, expression) : undefined
			const options: Record<string, 'env' | 'file' | 'code'> = {
				fromEnv: 'env',
				fromFile: 'file',
				inlineSecret: 'code',
			}
			const selected = helper && options[helper]
			if (selected) {
				const args = directCallArguments(expression, helper, file, error)
				if (selected === 'code') {
					if (
						args.length !== 1 ||
						!args[0] ||
						readIdentifier(unwrapExpression(args[0])) === 'undefined'
					) {
						error(
							`[static-application] ${file} inlineSecret() requires one defined value argument`,
							{ code: 'invalid_declaration', node: expression, file },
						)
					}
					found.push({ kind, path, source: 'code', node: ref.node })
					return
				}
				if (args.length === 0 || args.length > 2) {
					error(`[static-application] ${file} ${helper}() expects 1 or 2 arguments`, {
						code: 'invalid_declaration',
						node: expression,
						file,
					})
				}
				const name = readLiteralString(args[0])
				if (
					name === undefined ||
					!name ||
					name.includes('\0') ||
					(selected === 'env' && !ENVIRONMENT_NAME.test(name))
				)
					error(`[static-application] ${file} ${helper}() requires a literal input name`, {
						code: 'unsupported_expression',
						node: expression,
						file,
					})
				let format: 'json' | 'text' | 'binary' | undefined
				const settings = args[1] && unwrapExpression(args[1])
				if (settings && readIdentifier(settings) !== 'undefined') {
					if (settings.type !== 'ObjectExpression') {
						error(`[static-application] ${file} ${helper}() options must be an object literal`, {
							code: 'unsupported_expression',
							node: settings,
							file,
						})
					}
					const allowedKeys =
						selected === 'file'
							? new Set(['format', 'optional', 'trimTrailingNewline'])
							: new Set(['format', 'optional'])
					const optionProps = directObjectProperties(settings, helper, file, error)
					for (const [optKey, prop] of optionProps) {
						if (!allowedKeys.has(optKey)) {
							error(
								`[static-application] ${file} ${helper}() has unsupported option ${JSON.stringify(optKey)}`,
								{ code: 'invalid_declaration', node: prop, file },
							)
						}
					}
					const formatProp = optionProps.get('format')
					if (formatProp) {
						const rawFormat = readLiteralString(unwrapExpression(formatProp.value))
						if (rawFormat !== 'text' && rawFormat !== 'json' && rawFormat !== 'binary') {
							error(
								`[static-application] ${file} ${helper}() format must be "text", "json", or "binary"`,
								{ code: 'invalid_declaration', node: formatProp.value, file },
							)
						}
						format = rawFormat
					}
					const optionalProp = optionProps.get('optional')
					if (optionalProp) {
						const optionalVal = unwrapExpression(optionalProp.value)
						if (optionalVal.type !== 'Literal' || typeof optionalVal.value !== 'boolean') {
							error(`[static-application] ${file} ${helper}() optional must be a boolean literal`, {
								code: 'invalid_declaration',
								node: optionalProp.value,
								file,
							})
						}
					}
					const trimProp = optionProps.get('trimTrailingNewline')
					if (trimProp) {
						const trimVal = unwrapExpression(trimProp.value)
						if (trimVal.type !== 'Literal' || typeof trimVal.value !== 'boolean') {
							error(
								`[static-application] ${file} fromFile() trimTrailingNewline must be a boolean literal`,
								{ code: 'invalid_declaration', node: trimProp.value, file },
							)
						}
						if (
							format === 'json' ||
							format === 'binary' ||
							(kind === 'config' && path.length === 0)
						) {
							error(
								`[static-application] ${file} fromFile() trimTrailingNewline is not allowed for JSON/binary format or JSON config layers`,
								{ code: 'invalid_declaration', node: trimProp, file },
							)
						}
					}
				}
				found.push({
					kind,
					path,
					source: selected,
					node: ref.node,
					name,
					...(format ? { format } : {}),
				})
				return
			}
			if (kind === 'vault' && path.length > 0)
				error(
					`[static-application] ${file} vault record ${path[0]} requires an explicit input source`,
					{ node: expression, file },
				)
			if (expression.type === 'ObjectExpression') {
				if (kind === 'config' && path.length > 0)
					found.push({ kind, path, source: 'literal', node: ref.node })
				for (const member of arrayOf(expression.properties) as AstNode[]) {
					if (member.type === 'SpreadElement') {
						await visit(kind, path, { module: source.module, node: member.argument as AstNode })
						continue
					}
					const name = directPropertyName(member.key)
					if (name !== undefined && member.type === 'Property')
						await visit(kind, [...path, name], {
							module: source.module,
							node: member.value as AstNode,
						})
				}
			} else if (path.length === 0 && expression.type === 'ArrayExpression') {
				for (const layer of arrayOf(expression.elements) as AstNode[])
					if (layer) await visit(kind, path, { module: source.module, node: layer })
			} else if (kind === 'config' && path.length > 0) {
				found.push({ kind, path, source: 'literal', node: ref.node })
			}
		} catch (failure) {
			if (!recover) throw failure
			recover(failure, ref.node)
		} finally {
			active.delete(expression)
		}
	}
	for (const kind of ['config', 'vault'] as const) {
		const value = node.fields.get(kind)?.value
		if (value) await visit(kind, [], { module: node.module, node: value })
	}
	return found
}

/** Shared source-only application shape; neither consumer executes the factory. */
export function readApplicationDeclaration(options: {
	ast: Program
	code: string
	id: string
	error: DeclarationError
}): {
	module: SchemaModule
	factory: AstNode
	fields: ObjectFields
	defaultExportBinding?: string
} {
	const { ast, code, id, error } = options
	let module = collectConfigSchemaModule(ast, code, id)

	const defaults = ast.body.filter((statement) => statement.type === 'ExportDefaultDeclaration')
	if (defaults.length !== 1) {
		error(`[static-application] ${id} must contain exactly one default export`)
	}
	let declaration = unwrapExpression((defaults[0] as unknown as AstNode).declaration as AstNode)
	let defaultExportBinding: string | undefined
	if (declaration.type === 'Identifier') {
		const name = readIdentifier(declaration)
		if (name && !module.imports.has(name) && !module.mutableBindings.has(name)) {
			const init = module.declarations.get(name)
			if (init) {
				declaration = unwrapExpression(init)
				defaultExportBinding = name
			}
		}
	}
	const helper = resolveApplicationCallHelper(module, declaration)
	if (!helper) {
		error(
			`[application] ${id} must default-export an application declared with defineHostApplication() or defineApplication()`,
		)
	}
	const factoryArguments = directCallArguments(declaration, helper, id, error)
	const factory = factoryArguments[0] && unwrapExpression(factoryArguments[0])
	if (
		factoryArguments.length !== 1 ||
		!factory ||
		!['ArrowFunctionExpression', 'FunctionExpression'].includes(String(factory.type))
	) {
		error(`[application] ${id} ${helper} requires one inline factory`)
	}
	// Factory bindings must never accidentally resolve to a same-named module import.
	const shadowed = factoryBindings(factory)
	module = {
		...module,
		imports: new Map([...module.imports].filter(([name]) => !shadowed.has(name))),
		declarations: new Map([...module.declarations].filter(([name]) => !shadowed.has(name))),
		classes: new Map([...module.classes].filter(([name]) => !shadowed.has(name))),
		locals: new Set([...module.locals].filter((name) => !shadowed.has(name))),
	}
	let application = unwrapExpression(factory.body as AstNode)
	if (application.type === 'BlockStatement') {
		const statements = arrayOf(application.body) as AstNode[]
		const returns = collectFactoryReturns(application)
		const last = statements.at(-1)
		if (
			returns.length !== 1 ||
			last?.type !== 'ReturnStatement' ||
			returns[0] !== last ||
			!last.argument
		) {
			error(
				`[application] ${id} factory must have one unconditional final return of an application object`,
			)
		}
		application = unwrapExpression(last.argument as AstNode)
	}
	if (application.type !== 'ObjectExpression') {
		error(`[application] ${id} factory must return an application object directly`)
	}
	const fields = directObjectProperties(application, 'application', id, error)

	return {
		module,
		factory,
		fields,
		...(defaultExportBinding ? { defaultExportBinding } : {}),
	}
}

function sourceRange(module: SchemaModule, node: AstNode): string {
	if (typeof node.start !== 'number' || typeof node.end !== 'number') return module.id
	const lines = module.code.slice(0, node.start).split('\n')
	return `${module.id}:${lines.length}:${lines.at(-1)!.length + 1} (${node.start}..${node.end})`
}

/** Reject obvious violations of the immutable catalog contract; this is not effect analysis. */
function assertDeclarationsNotMutated(
	factory: AstNode,
	catalog: AstNode,
	role: string,
	id: string,
	error: DeclarationError,
): void {
	const catalogName = readIdentifier(unwrapExpression(catalog))
	if (!catalogName) return
	const readMethods = new Set([
		'map',
		'filter',
		'slice',
		'concat',
		'includes',
		'indexOf',
		'lastIndexOf',
		'find',
		'findIndex',
		'findLast',
		'findLastIndex',
		'some',
		'every',
		'flat',
		'flatMap',
		'toReversed',
		'toSorted',
		'toSpliced',
		'with',
		'at',
		'entries',
		'keys',
		'values',
	])
	const refers = (node: AstNode | undefined): boolean =>
		Boolean(node && readIdentifier(unwrapExpression(node)) === catalogName)
	const rooted = (node: AstNode | undefined): boolean => {
		if (!node) return false
		const expression = unwrapExpression(node)
		return (
			refers(expression) ||
			(expression.type === 'MemberExpression' && rooted(expression.object as AstNode))
		)
	}
	const reject = () =>
		error(
			`[static-application] ${id} ${role} declaration ${catalogName} must remain immutable; mutation, aliasing and passing the catalog to helpers are not supported`,
		)
	const visit = (node: AstNode): void => {
		if (isFunctionOrClass(node)) {
			if (node.type === 'ClassDeclaration' || node.type === 'ClassExpression') return
			if (factoryBindings(node).has(catalogName)) return
		}
		if (node.type === 'BlockStatement' && blockBindings(node).has(catalogName)) return
		if (node.type === 'CatchClause' && bindingNames(node.param as AstNode).has(catalogName)) return
		if (['ForStatement', 'ForInStatement', 'ForOfStatement'].includes(String(node.type))) {
			const declaration = (node.init ?? node.left) as AstNode | undefined
			if (
				declaration?.type === 'VariableDeclaration' &&
				declaration.kind !== 'var' &&
				arrayOf(declaration.declarations).some((raw) =>
					bindingNames((raw as AstNode).id as AstNode).has(catalogName),
				)
			)
				return
		}
		if (
			node.type === 'AssignmentExpression' &&
			(rooted(node.left as AstNode) || refers(node.right as AstNode))
		)
			reject()
		if (node.type === 'UpdateExpression' && rooted(node.argument as AstNode)) reject()
		if (
			node.type === 'UnaryExpression' &&
			node.operator === 'delete' &&
			rooted(node.argument as AstNode)
		)
			reject()
		if (node.type === 'VariableDeclarator' && refers(node.init as AstNode)) reject()
		if (node.type === 'CallExpression' || node.type === 'NewExpression') {
			if (arrayOf(node.arguments).some((raw) => refers(raw as AstNode))) reject()
			const callee = node.callee as AstNode
			if (callee.type === 'MemberExpression' && rooted(callee.object as AstNode)) {
				const method = callee.computed
					? readLiteralString(callee.property)
					: readIdentifier(callee.property)
				if (!refers(callee.object as AstNode) || !method || !readMethods.has(method)) reject()
			}
		}
		for (const child of astChildren(node)) visit(child)
	}
	visit(factory.body as AstNode)
}

export function unwrapExpression(node: AstNode): AstNode {
	while (
		[
			'TSSatisfiesExpression',
			'TSAsExpression',
			'ParenthesizedExpression',
			'TSNonNullExpression',
		].includes(String(node.type))
	) {
		node = node.expression as AstNode
	}
	return node
}

/** Ignore nested functions: their return statements do not return from the app factory. */
function collectFactoryReturns(node: AstNode): AstNode[] {
	if (
		['ArrowFunctionExpression', 'FunctionExpression', 'FunctionDeclaration'].includes(
			String(node.type),
		)
	)
		return []
	if (node.type === 'ReturnStatement') return [node]
	return Object.values(node).flatMap((value) => {
		if (Array.isArray(value))
			return value.flatMap((item) =>
				item && typeof item === 'object' && 'type' in item
					? collectFactoryReturns(item as AstNode)
					: [],
			)
		return value && typeof value === 'object' && 'type' in value
			? collectFactoryReturns(value as AstNode)
			: []
	})
}

export function directObjectProperties(
	node: AstNode,
	label: string,
	id: string,
	error: DeclarationError,
): Map<string, AstNode & { value: AstNode }> {
	const properties = new Map<string, AstNode & { value: AstNode }>()
	for (const [index, rawProperty] of arrayOf(node.properties).entries()) {
		const property = rawProperty as AstNode
		if (property.type === 'SpreadElement') {
			error(`[static-application] ${id} ${label} does not allow spread properties`, {
				code: 'unsupported_expression',
				node: property,
			})
		}
		if (property.type !== 'Property' || property.computed === true) {
			error(`[static-application] ${id} ${label} property[${index}] must use a direct key`, {
				code: 'unsupported_expression',
				node: property,
			})
		}
		const key = directPropertyName(property.key)
		const value = property.value as AstNode | undefined
		if (
			!key ||
			!value ||
			key.length > 256 ||
			key.includes('\0') ||
			['__proto__', 'constructor', 'prototype'].includes(key)
		) {
			error(`[static-application] ${id} ${label} property[${index}] must use a direct data key`, {
				code: 'invalid_declaration',
				node: property,
			})
		}
		if (properties.has(key)) {
			error(`[static-application] ${id} ${label} contains duplicate key ${JSON.stringify(key)}`, {
				code: 'invalid_declaration',
				node: property,
			})
		}
		properties.set(key, property as AstNode & { value: AstNode })
	}
	return properties
}

function directPropertyName(value: unknown): string | undefined {
	return readIdentifier(value) ?? readLiteralString(value)
}

function directCallArguments(
	call: AstNode,
	label: string,
	id: string,
	error: DeclarationError,
): AstNode[] {
	const args = arrayOf(call.arguments).map((argument) => argument as AstNode)
	if (args.some((argument) => argument.type === 'SpreadElement')) {
		error(`[static-application] ${id} ${label} does not allow spread arguments`)
	}
	return args
}

function assertCompatibleFanout(
	targets: readonly StaticConfigEnvironmentTarget[],
	id: string,
	error: DeclarationError,
): void {
	const transports = new Map<string, string>()
	for (const target of targets) {
		const previous = transports.get(target.environmentName)
		if (previous !== undefined && previous !== target.projection.transport) {
			error(
				`[static-application] ${id} config environment ${target.environmentName} has conflicting derived transports ${previous} and ${target.projection.transport}`,
			)
		}
		transports.set(target.environmentName, target.projection.transport)
	}
}

function arrayOf(value: unknown): unknown[] {
	return Array.isArray(value) ? value : []
}

function sourceSymbolKey(symbol: ConfigSourceSymbol): string {
	return `${symbol.moduleId}\0${symbol.local}`
}
