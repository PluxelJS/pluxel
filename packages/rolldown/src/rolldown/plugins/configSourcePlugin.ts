import { verifyStaticSecretPlacement } from './staticConfigEnvironmentSchema.ts'
/**
 * Extracts the single Plugin config declaration before TypeScript class fields are lowered.
 *
 * The authoring contract is intentionally narrow: a concrete marked Plugin may declare at most
 * one non-#private class field initialized by `this.configs.use(ObjectSchema)`. A PluginPart uses
 * the same authoring shape and lowers to Part-owned metadata. The runtime helper
 * performs the final Standard Schema/ObjectSchema validation while this pass owns declaration
 * shape, cardinality and source capture.
 */
import { readFile } from 'node:fs/promises'
import MagicString from 'magic-string'
import { visitorKeys, type Program } from 'oxc-parser'
import { analyzeConfigDeclarations, mayUseConfigs } from '../../config-declarations.ts'
import type { OxNode } from '../../workspace/oxlint/types.ts'
import type { TransformPluginContext } from 'rolldown'
import { PLUGIN_LOWERING_ABI_VERSION } from '@pluxel/core/toolchain'
import { normalizeSchemaSource } from '../utils/configHandler.ts'
import { allowOptionalQuerySuffix, type ViteCompatPlugin } from './compat.ts'
import { sourceMemberPath, unwrapStaticExpression } from './configSourceScope.ts'
import {
	type AstNode,
	normalizePatterns,
	parseStandaloneWithLang,
	parseWithLang,
	readIdentifier,
	readLiteralString,
} from './pluginUtils.ts'

export interface ConfigSourcePluginOptions {
	include?: string | string[]
	exclude?: string | string[]
}

export type ConfigImportBinding = {
	readonly source: string
	readonly imported: string
	readonly namespace: boolean
}

export type ConfigDeclaration = {
	readonly className: string
	readonly fieldName: string
	readonly schemaExpression: string
	readonly source: string
	readonly target: 'plugin' | 'part'
}

/** Internal declaration facts shared by build rendering and source inspection. */
export type ConfigDeclarationFact = Omit<ConfigDeclaration, 'source'> & {
	readonly field: { readonly start: number; readonly end: number }
	readonly schema: {
		readonly start: number
		readonly end: number
		readonly expression: AstNode
		readonly reference: AstNode
		readonly inline: boolean
	}
}

type SourceExport =
	| { readonly kind: 'local'; readonly local: string }
	| { readonly kind: 'reexport'; readonly source: string; readonly imported: string }
	| { readonly kind: 'namespace'; readonly source: string }

export type ConfigSchemaModule = {
	readonly id: string
	readonly code: string
	readonly ast: Program
	readonly imports: ReadonlyMap<string, ConfigImportBinding>
	readonly classes: ReadonlyMap<string, AstNode>
	readonly declarations: ReadonlyMap<string, AstNode>
	readonly mutableBindings: ReadonlySet<string>
	readonly locals: ReadonlySet<string>
	readonly exports: ReadonlyMap<string, SourceExport>
	readonly exportAll: readonly string[]
}

export type ConfigSourceSymbol = {
	readonly moduleId: string
	readonly local: string
}

export type ConfigSourceExpression = {
	readonly module: ConfigSchemaModule
	readonly node: AstNode
	/** Names by which this object literal is referenced along this resolution path. */
	readonly objectBindings?: readonly {
		module: ConfigSchemaModule
		name: string
		keys: readonly (string | undefined)[]
	}[]
}

type SchemaFactoryPackage = 'valibot' | 'valibot-form' | '@pluxel/core'

export type ConfigSourceValue =
	| ({ readonly kind: 'expression' } & ConfigSourceExpression)
	| { readonly kind: 'package'; readonly source: SchemaFactoryPackage; readonly imported?: string }
	| { readonly kind: 'namespace'; readonly module: ConfigSchemaModule }

// null blocks an otherwise provable star export, while undefined means the name is absent.
type SourceValueResolution = (ConfigSourceValue & { exportBinding?: string }) | null | undefined

export type ConfigSchemaSourceResolver = {
	render(module: ConfigSchemaModule, expression: AstNode): Promise<string>
	resolveValue(ref: ConfigSourceExpression): Promise<ConfigSourceValue | undefined>
	configDeclaration(
		symbol: ConfigSourceSymbol,
		path: readonly string[],
		local?: ConfigSchemaModule,
	): Promise<(ConfigSourceExpression & { path: readonly string[] }) | undefined>
	resolveSymbol(
		module: ConfigSchemaModule,
		expression: AstNode,
	): Promise<ConfigSourceSymbol | undefined>
	resolveArray(
		module: ConfigSchemaModule,
		expression: AstNode,
	): Promise<ConfigSourceExpression | undefined>
}

const DEFAULT_METADATA_HELPER_IMPORT_SOURCE = '@pluxel/core/toolchain'

export function configSourcePlugin(options: ConfigSourcePluginOptions = {}): ViteCompatPlugin {
	const helperSource = DEFAULT_METADATA_HELPER_IMPORT_SOURCE
	const include = normalizePatterns(options.include, [
		'**/*.ts',
		'**/*.tsx',
		'**/*.mts',
		'**/*.cts',
	]).map(allowOptionalQuerySuffix)
	const exclude = normalizePatterns(options.exclude, [
		'**/node_modules/**',
		'**/*.d.ts',
		'**/*.d.mts',
		'**/*.d.cts',
	]).map(allowOptionalQuerySuffix)

	return {
		name: 'pluxel-config-source',
		enforce: 'pre',
		transform: {
			filter: { id: { include, exclude } },
			async handler(this: TransformPluginContext, code, rawId) {
				if (code.includes('// [pluxel-config] Injected definition')) return null
				if (!mayUseConfigs(code)) {
					return null
				}
				const id = stripQuery(rawId)
				const ast = parseWithLang(this, code, id)
				if (!ast) this.error(`[pluxel-config] failed to parse ${id}`)
				const declarations = await extractConfigDeclarations(
					ast,
					code,
					id,
					createConfigSchemaSourceResolver(this),
					(message) => this.error(message),
				)
				if (declarations.length === 0) return null
				const hasPluginConfigs = declarations.some((item) => item.target === 'plugin')
				const hasPartConfigs = declarations.some((item) => item.target === 'part')
				const imports = [
					hasPluginConfigs ? '__setPluginConfig as __pluxelSetPluginConfig' : undefined,
					hasPartConfigs ? '__setPluginPartConfig as __pluxelSetPluginPartConfig' : undefined,
				].filter((value): value is string => Boolean(value))
				const lines = [
					'// [pluxel-config] Injected definition',
					`import { ${imports.join(', ')} } from ${JSON.stringify(helperSource)};`,
				]
				for (const declaration of declarations) {
					const helper =
						declaration.target === 'plugin'
							? '__pluxelSetPluginConfig'
							: '__pluxelSetPluginPartConfig'
					lines.push(
						`${helper}(${declaration.className}, { abiVersion: ${PLUGIN_LOWERING_ABI_VERSION}, fieldName: ${JSON.stringify(declaration.fieldName)}, schema: ${declaration.schemaExpression}, source: ${JSON.stringify(declaration.source)} });`,
					)
				}
				const transformed = new MagicString(code).append(`\n${lines.join('\n')}\n`)
				return {
					code: transformed.toString(),
					map: transformed.generateMap({ source: id, includeContent: true, hires: true }),
				}
			},
		},
	}
}

export async function extractConfigDeclarations(
	ast: Program,
	code: string,
	id: string,
	sourceResolver: ConfigSchemaSourceResolver,
	error: (message: string) => never,
): Promise<ConfigDeclaration[]> {
	const { module, declarations } = extractConfigDeclarationFacts(ast, code, id, error)
	await assertConfigDeclarationContracts(module, declarations, sourceResolver)
	const out: ConfigDeclaration[] = []
	for (const declaration of declarations) {
		out.push({
			className: declaration.className,
			fieldName: declaration.fieldName,
			schemaExpression: declaration.schemaExpression,
			source: await sourceResolver.render(module, declaration.schema.expression),
			target: declaration.target,
		})
	}
	return out
}

export async function assertConfigDeclarationContracts(
	module: ConfigSchemaModule,
	facts: readonly ConfigDeclarationFact[],
	resolver: ConfigSchemaSourceResolver,
): Promise<void> {
	for (const [name, declaration] of module.classes) {
		const members = (declaration.body as AstNode).body as AstNode[]
		for (const member of members) {
			if (member.type !== 'PropertyDefinition' || !member.computed) continue
			const key = member.key as AstNode
			const direct = readIdentifier(key)
			const imported = direct && module.imports.get(direct)
			const namespace = key.type === 'MemberExpression' && readIdentifier(key.object)
			const nsImport = namespace && module.imports.get(namespace)
			if (
				!(
					imported &&
					imported.source === '@pluxel/core' &&
					imported.imported === 'CONFIG_SCHEMA'
				) &&
				!(
					nsImport &&
					nsImport.source === '@pluxel/core' &&
					nsImport.namespace &&
					readIdentifier(key.property) === 'CONFIG_SCHEMA'
				)
			)
				continue
			const config = facts.find((fact) => fact.className === name && fact.target === 'plugin')
			const annotation = (member.typeAnnotation as AstNode | undefined)?.typeAnnotation as
				| AstNode
				| undefined
			const reference =
				annotation?.type === 'TSTypeQuery' ? (annotation.exprName as AstNode) : undefined
			if (!config || !reference || !member.static || !member.declare || !member.readonly)
				throw new TypeError(
					`${module.id}: ${name} must declare static readonly [CONFIG_SCHEMA] with typeof its configs.use() schema.`,
				)
			const [left, right] = await Promise.all([
				resolver.resolveValue({ module, node: reference }),
				resolver.resolveValue({ module, node: config.schema.reference }),
			])
			const same =
				left?.kind === 'expression' &&
				right?.kind === 'expression' &&
				left.module.id === right.module.id &&
				left.node.start === right.node.start &&
				left.node.end === right.node.end
			const source = (node: AstNode) => module.code.slice(Number(node.start), Number(node.end))
			if (!same && source(reference) !== source(config.schema.reference))
				throw new TypeError(
					`${module.id}: ${name} [CONFIG_SCHEMA] must reference the schema passed to configs.use().`,
				)
		}
	}
	for (const config of facts)
		await verifyStaticSecretPlacement(resolver, { module, node: config.schema.reference })
}

/** Validate declaration shape and retain source facts without rendering or evaluating schemas. */
export function extractConfigDeclarationFacts(
	ast: Program,
	code: string,
	id: string,
	error: (message: string) => never,
): { module: ConfigSchemaModule; declarations: readonly ConfigDeclarationFact[] } {
	const module = collectConfigSchemaModule(ast, code, id)
	const analysis = analyzeConfigDeclarations(ast as unknown as OxNode, visitorKeys)
	for (const issue of analysis.issues) {
		const line = code.slice(0, Number(issue.node.start)).split('\n').length
		error(`[pluxel-config] ${id}:${line} ${issue.message}`)
	}
	const out: ConfigDeclarationFact[] = []
	for (const { className, fieldName, target, member, schema } of analysis.fields) {
		const start = position(schema.start, error, `${className}.${fieldName} schema start`)
		const end = position(schema.end, error, `${className}.${fieldName} schema end`)
		const schemaExpression = code.slice(start, end)
		if (!schemaExpression.trim()) {
			error(`[pluxel-config] ${id} ${className}.${fieldName} schema is empty`)
		}
		const reference = unwrapStaticExpression(schema)
		out.push({
			className,
			fieldName,
			schemaExpression,
			field: {
				start: position(member.start, error, `${className}.${fieldName} field start`),
				end: position(member.end, error, `${className}.${fieldName} field end`),
			},
			schema: {
				start,
				end,
				expression: schema,
				reference,
				inline: reference.type !== 'Identifier' && reference.type !== 'MemberExpression',
			},
			target,
		})
	}
	return { module, declarations: out }
}

export function collectConfigSchemaModule(
	ast: Program,
	code: string,
	id: string,
): ConfigSchemaModule {
	const classes = new Map<string, AstNode>()
	const declarations = new Map<string, AstNode>()
	const mutableBindings = new Set<string>()
	const locals = new Set<string>()
	const imports = new Map<string, ConfigImportBinding>()
	const exports = new Map<string, SourceExport>()
	const exportAll: string[] = []
	const collectVariables = (declaration: AstNode | undefined, exported: boolean) => {
		if (declaration?.type !== 'VariableDeclaration') return
		for (const rawItem of arrayOf(declaration.declarations)) {
			const item = rawItem as AstNode
			const name = readIdentifier(item.id)
			const init = item.init as AstNode | undefined
			if (!name) continue
			locals.add(name)
			if (declaration.kind !== 'const') mutableBindings.add(name)
			if (init) declarations.set(name, init)
			if (exported) exports.set(name, { kind: 'local', local: name })
		}
	}
	const collectNamedDeclaration = (declaration: AstNode | undefined, exported: boolean) => {
		collectVariables(declaration, exported)
		if (declaration?.type !== 'ClassDeclaration' && declaration?.type !== 'FunctionDeclaration') {
			return
		}
		const name = readIdentifier(declaration.id)
		if (!name) return
		locals.add(name)
		if (declaration.type === 'ClassDeclaration') classes.set(name, declaration)
		if (exported) exports.set(name, { kind: 'local', local: name })
	}

	for (const statement of ast.body ?? []) {
		const node = statement as unknown as AstNode
		if (node.type === 'ImportDeclaration') {
			if (node.importKind === 'type') continue
			const source = readLiteralString(node.source)
			if (!source) continue
			for (const rawSpecifier of arrayOf(node.specifiers)) {
				const specifier = rawSpecifier as AstNode
				if (specifier.importKind === 'type') continue
				const local = readIdentifier(specifier.local)
				if (!local) continue
				imports.set(local, {
					source,
					imported:
						specifier.type === 'ImportDefaultSpecifier'
							? 'default'
							: (propertyName(specifier.imported) ?? local),
					namespace: specifier.type === 'ImportNamespaceSpecifier',
				})
			}
			continue
		}
		if (node.type === 'ExportAllDeclaration') {
			if (node.exportKind === 'type') continue
			const source = readLiteralString(node.source)
			const exported = propertyName(node.exported)
			if (source) {
				if (exported) exports.set(exported, { kind: 'namespace', source })
				else exportAll.push(source)
			}
			continue
		}
		if (node.type === 'VariableDeclaration') {
			collectNamedDeclaration(node, false)
			continue
		}
		if (node.type === 'ClassDeclaration' || node.type === 'FunctionDeclaration') {
			collectNamedDeclaration(node, false)
			continue
		}
		if (node.type === 'ExportDefaultDeclaration') {
			const declaration = node.declaration as AstNode | undefined
			const local = readIdentifier(declaration)
			if (local) {
				exports.set('default', { kind: 'local', local })
			} else if (declaration && typeof declaration.start === 'number') {
				const defaultLocal = '__pluxel_default_schema__'
				declarations.set(defaultLocal, declaration)
				exports.set('default', { kind: 'local', local: defaultLocal })
			}
			continue
		}
		if (node.type !== 'ExportNamedDeclaration' || node.exportKind === 'type') continue
		collectNamedDeclaration(node.declaration as AstNode | undefined, true)
		const source = readLiteralString(node.source)
		for (const rawSpecifier of arrayOf(node.specifiers)) {
			const specifier = rawSpecifier as AstNode
			if (specifier.exportKind === 'type') continue
			const exported = propertyName(specifier.exported)
			const local = propertyName(specifier.local)
			if (!exported || !local) continue
			exports.set(
				exported,
				source ? { kind: 'reexport', source, imported: local } : { kind: 'local', local },
			)
		}
	}

	return {
		id,
		code,
		ast,
		imports,
		classes,
		declarations,
		mutableBindings,
		locals,
		exports,
		exportAll,
	}
}

const symbolKey = (symbol: ConfigSourceSymbol): string => `${symbol.moduleId}\0${symbol.local}`

/** Value identity through ordinary imports, aliases and star exports. The caller owns module IO. */
export function createSourceSymbolResolver(
	resolveModule: (source: string, importer: string) => Promise<ConfigSchemaModule | undefined>,
) {
	const resolveExportSymbol = async (
		module: ConfigSchemaModule,
		name: string,
		seen: Set<string>,
	): Promise<ConfigSourceSymbol | null | undefined> => {
		const key = `${module.id}#symbol-export:${name}`
		if (seen.has(key)) return undefined
		seen.add(key)
		try {
			const target = module.exports.get(name)
			if (target) {
				if (target.kind === 'local') return await resolveLocalSymbol(module, target.local, seen)
				if (target.kind === 'namespace') return undefined
				const next = await resolveModule(target.source, module.id)
				return next ? await resolveExportSymbol(next, target.imported, seen) : undefined
			}
			if (name === 'default') return undefined
			let found: ConfigSourceSymbol | undefined
			for (const source of module.exportAll) {
				const next = await resolveModule(source, module.id)
				const candidate = next ? await resolveExportSymbol(next, name, seen) : undefined
				if (candidate === null) return null
				if (!candidate) continue
				if (found && symbolKey(found) !== symbolKey(candidate)) return null
				found = candidate
			}
			return found
		} finally {
			seen.delete(key)
		}
	}

	const resolveLocalSymbol = async (
		module: ConfigSchemaModule,
		name: string,
		seen: Set<string>,
	): Promise<ConfigSourceSymbol | null | undefined> => {
		const binding = module.imports.get(name)
		if (binding) {
			if (binding.namespace) return undefined
			const target = await resolveModule(binding.source, module.id)
			return target ? resolveExportSymbol(target, binding.imported, seen) : undefined
		}
		return module.locals.has(name) ? { moduleId: module.id, local: name } : undefined
	}

	return {
		async local(module: ConfigSchemaModule, name: string) {
			return (await resolveLocalSymbol(module, name, new Set())) ?? undefined
		},
		async exported(module: ConfigSchemaModule, name: string) {
			return (await resolveExportSymbol(module, name, new Set())) ?? undefined
		},
	}
}

export function createConfigSchemaSourceResolver(
	context: Pick<TransformPluginContext, 'resolve'>,
	readSource: (id: string) => Promise<string> = (id) => readFile(id, 'utf8'),
	options: { readonly cache?: boolean } = {},
): ConfigSchemaSourceResolver {
	const modules = new Map<string, Promise<ConfigSchemaModule | undefined>>()
	const pending = new Set<string>()

	const loadModule = (id: string): Promise<ConfigSchemaModule | undefined> => {
		const clean = stripQuery(id)
		let result = modules.get(clean)
		if (!result) {
			result = readSource(clean)
				.then((code) => {
					const ast = parseStandaloneWithLang(code, clean, options)
					return ast ? collectConfigSchemaModule(ast, code, clean) : undefined
				})
				.catch((): undefined => undefined)
			modules.set(clean, result)
		}
		return result
	}

	const resolveModule = async (
		source: string,
		importer: string,
	): Promise<ConfigSchemaModule | undefined> => {
		if (typeof context.resolve !== 'function') return undefined
		const resolved = await context.resolve(source, importer, { skipSelf: true })
		return resolved?.id ? loadModule(resolved.id) : undefined
	}

	const symbols = createSourceSymbolResolver(resolveModule)

	// A deployable factory must trace back to a package import. Keep the original module
	// and expression for all other values so projection can read only the selected path.
	const resolveImportedValue = async (
		module: ConfigSchemaModule,
		source: string,
		imported: string | undefined,
		seen: ReadonlySet<string>,
	): Promise<SourceValueResolution> => {
		if (source === '@pluxel/core' && (imported === 'secret' || imported === undefined))
			return { kind: 'package', source, imported }
		if (source === 'valibot' || source === 'valibot-form') {
			if (imported !== undefined) {
				const namespace =
					source === 'valibot' ? await import('valibot') : await import('valibot-form')
				if (!Object.hasOwn(namespace, imported)) return undefined
			}
			return { kind: 'package', source, imported }
		}
		const next = await resolveModule(source, module.id)
		if (!next) return null
		return imported === undefined
			? { kind: 'namespace', module: next }
			: resolveExportValue(next, imported, seen)
	}

	const resolveExportValue = async (
		module: ConfigSchemaModule,
		name: string,
		seen: ReadonlySet<string>,
	): Promise<SourceValueResolution> => {
		const key = `${module.id}#value-export:${name}`
		if (seen.has(key)) return undefined
		const nextSeen = new Set(seen).add(key)
		const target = module.exports.get(name)
		if (target?.kind === 'local') {
			const value = await resolveLocalValue(module, target.local, nextSeen)
			// ESM stars compare bindings. Two separately declared const aliases still
			// conflict even when their initializers point at exactly the same value.
			return value && !module.imports.has(target.local)
				? { ...value, exportBinding: symbolKey({ moduleId: module.id, local: target.local }) }
				: value
		}
		if (target)
			return resolveImportedValue(
				module,
				target.source,
				target.kind === 'reexport' ? target.imported : undefined,
				nextSeen,
			)
		if (name === 'default') return undefined
		let found: NonNullable<SourceValueResolution> | undefined
		for (const source of module.exportAll) {
			const candidate = await resolveImportedValue(module, source, name, nextSeen)
			if (candidate === null) return null
			if (candidate === undefined) continue
			if (found && valueKey(found) !== valueKey(candidate)) return null
			found = candidate
		}
		return found
	}

	const resolveLocalValue = async (
		module: ConfigSchemaModule,
		name: string,
		seen: ReadonlySet<string>,
	): Promise<SourceValueResolution> => {
		const key = `${module.id}#value-local:${name}`
		if (seen.has(key)) return undefined
		const nextSeen = new Set(seen).add(key)
		const binding = module.imports.get(name)
		const declaration = module.declarations.get(name)
		const value = binding
			? await resolveImportedValue(
					module,
					binding.source,
					binding.namespace ? undefined : binding.imported,
					nextSeen,
				)
			: declaration && !module.mutableBindings.has(name)
				? await resolveValueExpression(module, declaration, nextSeen)
				: module.locals.has(name)
					? null
					: undefined
		return withObjectBinding(value, module, { name, keys: [] })
	}

	const resolveValueExpression = async (
		module: ConfigSchemaModule,
		expression: AstNode,
		seen: ReadonlySet<string>,
	): Promise<SourceValueResolution> => {
		const node = unwrapStaticExpression(expression)
		if (node.type === 'Identifier') {
			const name = readIdentifier(node)!
			if (module.locals.has(name) || module.imports.has(name))
				return resolveLocalValue(module, name, seen)
		}
		if (node.type === 'MemberExpression') {
			const name = node.computed ? readLiteralString(node.property) : propertyName(node.property)
			if (name === undefined) return null
			const owner = await resolveValueExpression(module, node.object as AstNode, seen)
			if (owner?.kind === 'namespace')
				return withObjectBinding(
					await resolveExportValue(owner.module, name, seen),
					module,
					sourceMemberPath(node),
				)
			if (
				owner?.kind === 'package' &&
				(owner.imported === undefined ||
					(owner.source === 'valibot-form' && owner.imported === 'f'))
			)
				return { ...owner, imported: name }
			return null
		}
		return { kind: 'expression', module, node }
	}

	const valueKey = (value: NonNullable<SourceValueResolution>): string => {
		if (value.exportBinding !== undefined) return value.exportBinding
		if (value.kind === 'package') return `${value.source}#${value.imported ?? '*'}`
		if (value.kind === 'namespace') return `${value.module.id}#*`
		return `${value.module.id}#${String(value.node.start)}:${String(value.node.end)}`
	}

	const renderExport = async (
		module: ConfigSchemaModule,
		name: string,
	): Promise<string | undefined> => {
		const key = `${module.id}#export:${name}`
		if (pending.has(key)) return undefined
		pending.add(key)
		try {
			const target = module.exports.get(name)
			if (target) {
				if (target.kind === 'local') return renderIdentifier(module, target.local)
				if (target.kind === 'namespace')
					return target.source === 'valibot'
						? 'v'
						: target.source === 'valibot-form'
							? 'f'
							: undefined
				const next = await resolveModule(target.source, module.id)
				return next ? renderExport(next, target.imported) : undefined
			}
			let found: string | undefined
			for (const source of module.exportAll) {
				const next = await resolveModule(source, module.id)
				const candidate = next ? await renderExport(next, name) : undefined
				if (candidate === undefined) continue
				if (found !== undefined && found !== candidate) return undefined
				found = candidate
			}
			return found
		} finally {
			pending.delete(key)
		}
	}

	const renderIdentifier = async (module: ConfigSchemaModule, name: string): Promise<string> => {
		const declaration = module.declarations.get(name)
		if (declaration) {
			const key = `${module.id}#${name}`
			if (pending.has(key)) return name
			pending.add(key)
			try {
				return await renderExpression(module, declaration)
			} finally {
				pending.delete(key)
			}
		}

		const binding = module.imports.get(name)
		if (!binding) return name
		if (binding.source === '@pluxel/core' && binding.imported === 'secret') return 'secret'
		if (binding.source === 'valibot') {
			return binding.namespace ? 'v' : `v.${binding.imported}`
		}
		if (binding.source === 'valibot-form') {
			return binding.namespace ? 'f' : `f.${binding.imported}`
		}
		const target = await resolveModule(binding.source, module.id)
		return (target && (await renderExport(target, binding.imported))) ?? name
	}

	const renderExpression = async (module: ConfigSchemaModule, node: AstNode): Promise<string> => {
		if (node.type === 'Identifier') return renderIdentifier(module, readIdentifier(node) ?? '')
		const start = typeof node.start === 'number' ? node.start : undefined
		const end = typeof node.end === 'number' ? node.end : undefined
		if (start === undefined || end === undefined) return ''
		if (
			node.type === 'ArrowFunctionExpression' ||
			node.type === 'FunctionExpression' ||
			node.type === 'ClassExpression'
		) {
			return module.code.slice(start, end)
		}
		if (node.type === 'Property' && node.shorthand === true) {
			const value = node.value as AstNode | undefined
			const name = propertyName(node.key)
			return value && name
				? `${name}:${await renderExpression(module, value)}`
				: module.code.slice(start, end)
		}

		type Replacement = { start: number; end: number; text: string }
		const replacements: Replacement[] = []
		const seen = new Set<string>()
		for (const [field, value] of Object.entries(node)) {
			if (
				field === 'typeAnnotation' ||
				field === 'typeArguments' ||
				field === 'typeParameters' ||
				((node.type === 'Property' || node.type === 'MemberExpression') && field === 'key') ||
				(node.type === 'MemberExpression' && field === 'property')
			) {
				continue
			}
			const values = Array.isArray(value) ? value : [value]
			for (const rawChild of values) {
				if (!rawChild || typeof rawChild !== 'object') continue
				const child = rawChild as AstNode
				if (typeof child.type !== 'string') continue
				const childStart = typeof child.start === 'number' ? child.start : undefined
				const childEnd = typeof child.end === 'number' ? child.end : undefined
				if (
					childStart === undefined ||
					childEnd === undefined ||
					childStart < start ||
					childEnd > end ||
					(childStart === start && childEnd === end)
				) {
					continue
				}
				const key = `${childStart}:${childEnd}`
				if (seen.has(key)) continue
				seen.add(key)
				replacements.push({
					start: childStart,
					end: childEnd,
					text: await renderExpression(module, child),
				})
			}
		}

		let source = module.code.slice(start, end)
		for (const replacement of replacements.sort((left, right) => right.start - left.start)) {
			const localStart = replacement.start - start
			const localEnd = replacement.end - start
			source = `${source.slice(0, localStart)}${replacement.text}${source.slice(localEnd)}`
		}
		return source
	}

	async function configDeclaration(
		symbol: ConfigSourceSymbol,
		path: readonly string[],
		local?: ConfigSchemaModule,
		seen = new Set<string>(),
	): Promise<(ConfigSourceExpression & { path: readonly string[] }) | undefined> {
		const key = symbolKey(symbol)
		if (seen.has(key)) return undefined
		seen.add(key)
		const module = local?.id === symbol.moduleId ? local : await loadModule(symbol.moduleId)
		const type = module?.classes.get(symbol.local)
		if (!module || !type) return undefined
		const body = (type.body as AstNode).body as AstNode[]
		const part = body.find((member) => {
			if (propertyName(member.key) !== path[0]) return false
			const value = member.value as AstNode | undefined
			if (value?.type !== 'CallExpression') return false
			const callee = value.callee as AstNode
			const owner = callee.object as AstNode | undefined
			return (
				callee.type === 'MemberExpression' &&
				propertyName(callee.property) === 'use' &&
				owner?.type === 'MemberExpression' &&
				propertyName(owner.property) === 'parts' &&
				(owner.object as AstNode)?.type === 'ThisExpression'
			)
		})
		if (part) {
			const target = ((part.value as AstNode).arguments as AstNode[])[0]
			const name = readIdentifier(target)
			const selected = name && (await symbols.local(module, name))
			return selected ? configDeclaration(selected, path.slice(1), module, seen) : undefined
		}
		const { declarations } = extractConfigDeclarationFacts(
			module.ast,
			module.code,
			module.id,
			(message) => {
				throw new Error(message)
			},
		)
		const declaration = declarations.find((entry) => entry.className === symbol.local)
		return declaration && { module, node: declaration.schema.reference, path }
	}

	return {
		configDeclaration,
		async resolveValue({ module, node }) {
			return (await resolveValueExpression(module, node, new Set())) ?? undefined
		},
		async render(module, expression) {
			const source = await renderExpression(module, expression)
			return normalizeSchemaSource(
				source,
				(code, filename) => {
					const ast = parseStandaloneWithLang(code, filename)
					if (!ast) throw new Error(`[pluxel-config] failed to parse schema source for ${filename}`)
					return ast
				},
				module.id,
			)
		},
		async resolveSymbol(module, expression) {
			if (expression.type !== 'Identifier') return undefined
			const name = readIdentifier(expression)
			return name ? symbols.local(module, name) : undefined
		},
		async resolveArray(module, expression) {
			const resolved = await resolveValueExpression(module, expression, new Set())
			return resolved?.kind === 'expression' && resolved.node.type === 'ArrayExpression'
				? resolved
				: undefined
		},
	}
}

function withObjectBinding(
	value: SourceValueResolution,
	module: ConfigSchemaModule,
	binding: ReturnType<typeof sourceMemberPath>,
): SourceValueResolution {
	return binding && value?.kind === 'expression' && value.node.type === 'ObjectExpression'
		? { ...value, objectBindings: [...(value.objectBindings ?? []), { module, ...binding }] }
		: value
}

function stripQuery(id: string): string {
	return id.replace(/[?#].*$/, '')
}

function propertyName(value: unknown): string | undefined {
	return readIdentifier(value) ?? readLiteralString(value)
}

function arrayOf(value: unknown): unknown[] {
	return Array.isArray(value) ? value : []
}

function position(value: unknown, error: (message: string) => never, label: string): number {
	if (typeof value === 'number') return value
	return error(`[pluxel-config] cannot locate ${label}`)
}
