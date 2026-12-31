import { pluginDefinitionIndexKey, type PluginDefinitionAddress } from '@pluxel/core'
import { parsePluginControlDescriptor } from '@pluxel/core/internal/control-manifest'
import {
	collectConfigSchemaModule,
	createConfigSchemaSourceResolver,
	type ConfigSourceSymbol,
} from '../compiler/config-schema.ts'
import { parseStandaloneWithLang, readIdentifier, type AstNode } from '../compiler/ast.ts'
import {
	readApplicationDeclaration,
	readApplicationInputs,
	readApplicationNodes,
	resolveApplicationNodeOwner,
	unwrapExpression,
} from '../compiler/deploy-env/analyze.ts'
import type {
	InspectionInputs,
	InspectionSection,
	InspectionSourceLocation,
	InspectionDiagnostic,
	InspectionConfigBinding,
} from './contracts.ts'

class DeclarationGap extends Error {
	override readonly name = 'DeclarationGap'
	constructor(
		readonly code: string,
		message: string,
		readonly node?: AstNode,
		readonly file?: string,
	) {
		super(message)
	}
}

/** Application source navigation uses the build parser's declarations, never schema restoration. */
export async function inspectApplicationInputs(options: {
	application: InspectionInputs['application']
	read(id: string): Promise<string>
	resolve(source: string, importer: string): Promise<string | undefined>
	definition: PluginDefinitionAddress
	matchesPlugin(symbol: ConfigSourceSymbol): Promise<boolean>
	location(id: string, start: number, end: number): InspectionSourceLocation
	signal?: AbortSignal
}): Promise<InspectionSection<InspectionInputs>> {
	const { application, read, resolve, definition, matchesPlugin, location, signal } = options
	const id = application.entry
	const code = await read(id)
	const ast = parseStandaloneWithLang(code, id, { cache: false })
	const loc = (node: AstNode, file = id) => location(file, Number(node.start), Number(node.end))
	const gaps: InspectionDiagnostic[] = []
	const diagnostic = (failure: unknown, node?: AstNode, file = id): InspectionDiagnostic => {
		if (!(failure instanceof DeclarationGap)) throw failure
		const position = failure.node ?? node
		const source = failure.file ?? file
		return {
			code: failure.code,
			message: failure.message,
			file: source,
			...(position ? { location: loc(position, source) } : {}),
		}
	}
	const unsupported = (
		message: string,
		detail?: { code?: string; node?: AstNode; file?: string },
	): never => {
		throw new DeclarationGap(
			detail?.code ?? 'unsupported_expression',
			message,
			detail?.node,
			detail?.file,
		)
	}
	if (!ast)
		return {
			status: 'unavailable',
			reason: { code: 'invalid_declaration', message: 'Cannot parse application entry.', file: id },
		}
	let declaration: ReturnType<typeof readApplicationDeclaration>
	try {
		declaration = readApplicationDeclaration({ ast, code, id, error: unsupported })
	} catch (failure) {
		return { status: 'unavailable', reason: diagnostic(failure, ast as unknown as AstNode) }
	}
	// Resolver deliberately receives the query's observed read set and budget owner.
	let readFailure: unknown
	const resolver = createConfigSchemaSourceResolver(
		{
			async resolve(source, importer) {
				signal?.throwIfAborted()
				if (!importer) return null
				let resolved: string | undefined
				try {
					resolved = await resolve(source, importer)
				} catch (failure) {
					readFailure = failure
					throw failure
				}
				return resolved
					? { id: resolved, external: false, moduleSideEffects: null, meta: {} }
					: null
			},
		},
		async (file) => {
			try {
				return await read(file)
			} catch (failure) {
				readFailure = failure
				throw failure
			}
		},
		{ cache: false },
	)
	const checked = async <T>(promise: Promise<T>): Promise<T> => {
		const value = await promise
		signal?.throwIfAborted()
		if (readFailure) throw readFailure
		return value
	}
	const bindings: InspectionConfigBinding[] = []
	const nodes = await checked(
		readApplicationNodes({
			...declaration,
			sourceResolver: resolver,
			error: unsupported,
			recover(failure, file, node) {
				gaps.push(diagnostic(failure, node, file))
			},
		}),
	)
	let config: InspectionSourceLocation | null = null
	const matches = new Map<AstNode, Awaited<ReturnType<typeof resolveApplicationNodeOwner>> | null>()
	const definitionKey = pluginDefinitionIndexKey(definition)
	const sameDefinition = (address: PluginDefinitionAddress): boolean =>
		pluginDefinitionIndexKey(address) === definitionKey
	for (const node of nodes) {
		signal?.throwIfAborted()
		const { fields, module } = node
		const file = module.id
		const declared = node.forkId === undefined ? fields.get('config')?.value : undefined
		if (!fields.has('config')) continue
		let owner: Awaited<ReturnType<typeof resolveApplicationNodeOwner>>
		try {
			if (!matches.has(node.selector)) {
				const candidate = await checked(resolveApplicationNodeOwner(node, resolver, unsupported))
				let selected: boolean
				if (candidate.kind === 'literal') selected = sameDefinition(candidate.definition)
				else {
					const control =
						candidate.kind === 'reference'
							? await readControlDefinition(candidate.symbol, read)
							: undefined
					selected = control ? sameDefinition(control) : await matchesPlugin(candidate.symbol)
				}
				matches.set(node.selector, selected ? candidate : null)
			}
			const match = matches.get(node.selector)
			if (!match) continue
			owner = match
		} catch (failure) {
			if (failure instanceof DeclarationGap) {
				gaps.push(diagnostic(failure, node.selector, file))
				continue
			}
			if (
				!(failure instanceof Error) ||
				!('code' in failure) ||
				failure.code !== 'unresolved_symbol'
			)
				throw failure
			gaps.push(
				diagnostic(new DeclarationGap('unresolved_symbol', failure.message), node.selector, file),
			)
			continue
		}
		if (declared) config = loc(declared, file)
		const inputs = await checked(
			readApplicationInputs(node, resolver, unsupported, (failure, expression) =>
				gaps.push(diagnostic(failure, expression, file)),
			),
		)
		for (const input of inputs) {
			if (input.kind !== 'config' || (input.source !== 'env' && input.source !== 'file')) continue
			const schemaRef =
				owner.kind !== 'literal'
					? await checked(resolver.configDeclaration(owner.symbol, input.path, module))
					: undefined
			if (!schemaRef) {
				gaps.push(
					diagnostic(
						new DeclarationGap('unresolved_symbol', 'Cannot locate this.$use.config() for input.'),
						input.node,
						file,
					),
				)
				continue
			}
			const { node: expression, module: schemaModule } = schemaRef
			const unwrapped = unwrapExpression(expression)
			const symbol = await checked(resolver.resolveSymbol(schemaModule, unwrapped))
			let schemaLocation: InspectionSourceLocation | null = symbol
				? null
				: loc(expression, schemaModule.id)
			if (symbol) {
				const schemaCode = await read(symbol.moduleId)
				const schemaAst = parseStandaloneWithLang(schemaCode, symbol.moduleId, { cache: false })
				const target =
					schemaAst &&
					collectConfigSchemaModule(schemaAst, schemaCode, symbol.moduleId).declarations.get(
						symbol.local,
					)
				if (target) schemaLocation = loc(target, symbol.moduleId)
			} else if (unwrapped.type === 'MemberExpression') {
				const resolved = await checked(
					resolver.resolveValue({ module: schemaModule, node: unwrapped }),
				)
				if (resolved?.kind === 'expression' && resolved.node !== unwrapped) {
					schemaLocation = loc(resolved.node, resolved.module.id)
				}
			}
			const usage = loc(input.node, file)
			bindings.push({
				...(node.forkId === undefined ? {} : { forkId: node.forkId }),
				configPath: input.path,
				declaration: usage,
				schema: {
					expression: schemaModule.code.slice(Number(expression.start), Number(expression.end)),
					usage: loc(expression, schemaModule.id),
					declaration: schemaLocation,
					symbol: symbol?.local ?? null,
				},
				source:
					input.source === 'env'
						? { kind: 'env', name: input.name!, usage }
						: { kind: 'file', path: input.name!, usage },
			})
		}
	}

	bindings.sort(
		(a, b) =>
			a.declaration.file.localeCompare(b.declaration.file) ||
			a.declaration.start.line - b.declaration.start.line ||
			a.declaration.start.column - b.declaration.start.column ||
			JSON.stringify(a.configPath).localeCompare(JSON.stringify(b.configPath)),
	)
	const value = { application, bindings, config }
	return gaps.length > 0 ? { status: 'partial', value, gaps } : { status: 'complete', value }
}

/** Read the canonical definition of the generated control reference without importing it. */
async function readControlDefinition(
	symbol: ConfigSourceSymbol,
	read: (id: string) => Promise<string>,
): Promise<PluginDefinitionAddress | undefined> {
	const code = await read(symbol.moduleId)
	const ast = parseStandaloneWithLang(code, symbol.moduleId, { cache: false })
	if (!ast) return undefined
	const module = collectConfigSchemaModule(ast, code, symbol.moduleId)
	const reference = module.declarations.get(symbol.local)
	if (reference?.type !== 'CallExpression') return undefined
	const helper = readIdentifier(reference.callee)
	const binding = helper ? module.imports.get(helper) : undefined
	if (
		binding?.source !== '@pluxel/core/internal/control-reference' ||
		binding.imported !== 'createPluginControlReference' ||
		binding.namespace
	)
		return undefined
	const args = reference.arguments as AstNode[]
	if (args.length !== 1) return undefined
	const input = args[0]!
	try {
		return parsePluginControlDescriptor(
			JSON.parse(code.slice(Number(input.start), Number(input.end))),
		).definition
	} catch (cause) {
		throw Object.assign(new Error('Cannot read generated Plugin control definition.', { cause }), {
			code: 'unresolved_symbol',
		})
	}
}
