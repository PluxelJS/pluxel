import { readFile } from 'node:fs/promises'
import type { Program } from 'oxc-parser'
import { dirname, isAbsolute, resolve } from 'pathe'
import {
	parseWorkbenchPlacement,
	type WorkbenchIconGlyph,
	type WorkbenchIconGlyphMap,
} from '@pluxel/workbench/internal/transport'
import { normalizePatterns, parseStandaloneWithLang } from '../compiler/ast.ts'
import { allowOptionalQuerySuffix, type ViteCompatPlugin } from '../compiler/compat.ts'
import { normalizeViteId } from '../compiler/module-id.ts'
import { RolldownMagicString, toSourceMap } from '../magic-string.ts'
import { resolveWithOxc, type OxcResolveOptions } from '../resolver/oxc.ts'
import { resolveWorkbenchIconGlyph } from './icons.ts'

const WORKBENCH_PACKAGE_SOURCE = '@pluxel/workbench'
const WORKBENCH_TOOLCHAIN_SOURCE = '@pluxel/workbench/internal/toolchain'
const ATTACH_HELPER_IMPORT = '__attachWorkbenchIcons'
const ATTACH_HELPER_LOCAL = '__pluxelAttachWorkbenchIcons'
const GENERATED_PROJECTION_MARKER = '// Generated browser-only Workbench descriptor projection.'
const MAX_EVAL_DEPTH = 32

const HELPER_RESOLVE_OPTIONS: OxcResolveOptions = {
	conditionNames: ['@pluxel/hmr', '@pluxel/source', 'development', 'module', 'import', 'default'],
	extensions: ['.tsx', '.ts', '.jsx', '.js', '.mts', '.mjs', '.cts', '.cjs'],
	tsconfig: 'auto',
}

type AstNode = {
	type?: unknown
	start?: unknown
	end?: unknown
	name?: unknown
	value?: unknown
	[key: string]: unknown
}

type ImportBinding = Readonly<{
	source: string
	imported: string
	namespace: boolean
}>

type ExportBinding =
	| Readonly<{ kind: 'local'; local: string }>
	| Readonly<{ kind: 'reexport'; source: string; imported: string }>

type ParsedModule = Readonly<{
	id: string
	code: string
	ast: Program
	imports: ReadonlyMap<string, ImportBinding>
	exports: ReadonlyMap<string, ExportBinding>
	exportAll: readonly string[]
	constants: ReadonlyMap<string, AstNode>
	functions: ReadonlyMap<string, AstNode>
}>

type FunctionValue = Readonly<{
	kind: 'function'
	moduleId: string
	node: AstNode
}>

type EntryValue = Readonly<{
	kind: 'entry'
	placement?: StaticValue
}>

type StaticMap = Readonly<{
	kind: 'map'
	entries: ReadonlyMap<string, StaticValue>
	moduleId: string
	node: AstNode
}>

type StaticPrimitive = Readonly<{
	kind: 'primitive'
	value: string | number | boolean | null | undefined
	moduleId: string
	node: AstNode
}>

type StaticDynamic = Readonly<{
	kind: 'dynamic'
	moduleId: string
	node: AstNode
}>

type StaticValue = StaticPrimitive | StaticMap | FunctionValue | EntryValue | StaticDynamic

type EvalEnv = ReadonlyMap<string, StaticValue>

export type WorkbenchIconLoweringDiagnostic = Readonly<{
	file: string
	offset: number
	message: string
}>

export class WorkbenchIconLoweringError extends Error {
	override readonly name = 'WorkbenchIconLoweringError'
	constructor(readonly diagnostic: WorkbenchIconLoweringDiagnostic) {
		super(diagnostic.message)
	}
}

export type WorkbenchDefinitionIconLowering = Readonly<{
	callStart: number
	callEnd: number
	icons: WorkbenchIconGlyphMap
}>

export type WorkbenchIconsPluginOptions = Readonly<{
	include?: string | string[]
	exclude?: string | string[]
}>

/** Fast prefilter covering any module that can invoke `workbench.define(...)`. */
export function mayDefineWorkbench(code: string): boolean {
	if (code.includes(ATTACH_HELPER_LOCAL) || code.includes(GENERATED_PROJECTION_MARKER)) {
		return false
	}
	return code.includes('define') && (code.includes(WORKBENCH_PACKAGE_SOURCE) || code.includes('\\'))
}

/**
 * Validates and lowers static `placement.icon` and `group.icon` declarations on module-level
 * `workbench.define(...)` calls, attaching compact Tabler outline glyphs through
 * `@pluxel/workbench/internal/toolchain`.
 */
export function workbenchIconsPlugin(options: WorkbenchIconsPluginOptions = {}): ViteCompatPlugin {
	const include = normalizePatterns(options.include, [
		'**/*.ts',
		'**/*.tsx',
		'**/*.mts',
		'**/*.cts',
		'**/*.js',
		'**/*.jsx',
		'**/*.mjs',
		'**/*.cjs',
	]).map(allowOptionalQuerySuffix)
	const exclude = normalizePatterns(options.exclude, [
		'**/node_modules/**',
		'**/dist/**',
		'**/.pluxel/**',
		'**/*.d.ts',
		'**/*.d.mts',
		'**/*.d.cts',
	]).map(allowOptionalQuerySuffix)

	return {
		name: 'pluxel:workbench-icons',
		enforce: 'pre',
		transform: {
			filter: {
				id: { include, exclude },
			},
			async handler(code, rawId) {
				if (!mayDefineWorkbench(code)) return null
				const id = normalizeViteId(rawId)
				if (/(?:^|\/)node_modules\//.test(id) || /(?:^|\/)\.pluxel\//.test(id)) return null
				const ast = parseStandaloneWithLang(code, id)
				if (!ast) return null

				const watched = new Set<string>()
				let lowerings: readonly WorkbenchDefinitionIconLowering[]
				try {
					lowerings = await analyzeWorkbenchDefinitionIcons({
						id,
						code,
						ast,
						resolve: async (source, importer) => {
							const resolved = await this.resolve(source, importer, { skipSelf: true })
							if (!resolved?.id || resolved.external) return undefined
							const stripped = normalizeViteId(resolved.id)
							return isAbsolute(stripped) ? stripped : undefined
						},
						onReadFile: (file) => {
							if (file !== id && !watched.has(file)) {
								watched.add(file)
								this.addWatchFile(file)
							}
						},
					})
				} catch (error) {
					if (error instanceof WorkbenchIconLoweringError) {
						if (error.diagnostic.file === id) {
							this.error(error.diagnostic.message, error.diagnostic.offset)
						}
						this.error(error.diagnostic.message)
					}
					throw error
				}

				const withIcons = lowerings.filter((item) => Object.keys(item.icons).length > 0)
				if (withIcons.length === 0) return null

				const output = new RolldownMagicString(code)
				output.prepend(
					`import { ${ATTACH_HELPER_IMPORT} as ${ATTACH_HELPER_LOCAL} } from ${JSON.stringify(WORKBENCH_TOOLCHAIN_SOURCE)};\n`,
				)
				for (const item of withIcons) {
					output.prependLeft(item.callStart, `${ATTACH_HELPER_LOCAL}(`)
					output.appendRight(item.callEnd, `, ${JSON.stringify(item.icons)})`)
				}
				return {
					code: output.toString(),
					map: toSourceMap(output, { hires: true }),
				}
			},
		},
	}
}

/**
 * Offline validation entrypoint used by `pluxel lint` and tests.
 * Validates every static `placement.icon` and `group.icon` inside module-level
 * `workbench.define(...)` declarations, including cross-module helper imports.
 */
export async function analyzeWorkbenchDefinitionIcons(options: {
	id: string
	code: string
	ast: Program
	resolve?: (source: string, importer: string) => Promise<string | undefined>
	readSource?: (file: string) => Promise<string>
	onReadFile?: (file: string) => void
}): Promise<readonly WorkbenchDefinitionIconLowering[]> {
	const moduleCache = new Map<string, ParsedModule>()
	const resolveModule =
		options.resolve ??
		(async (source: string, importer: string) => {
			if (!source.startsWith('.')) return undefined
			const resolved = resolveWithOxc(dirname(importer), source, HELPER_RESOLVE_OPTIONS)
			return resolved?.path
		})
	const readSource = options.readSource ?? ((file: string) => readFile(file, 'utf8'))

	const rootId = resolve(options.id)
	const rootModule = indexParsedModule(rootId, options.code, options.ast)
	moduleCache.set(rootId, rootModule)

	const defineCalls = collectTopLevelDefineCalls(rootModule)
	if (defineCalls.length === 0) return []

	const getModule = async (file: string): Promise<ParsedModule | undefined> => {
		const normalized = resolve(file)
		const cached = moduleCache.get(normalized)
		if (cached) return cached
		if (/(?:^|\/)node_modules\//.test(normalized)) return undefined
		let source: string
		try {
			source = await readSource(normalized)
		} catch {
			return undefined
		}
		options.onReadFile?.(normalized)
		const parsed = parseStandaloneWithLang(source, normalized)
		if (!parsed) return undefined
		const indexed = indexParsedModule(normalized, source, parsed)
		moduleCache.set(normalized, indexed)
		return indexed
	}

	const resolveExportBinding = async (
		moduleId: string,
		exportName: string,
		seen: Set<string>,
	): Promise<{ moduleId: string; localName: string } | undefined> => {
		const key = `${moduleId}\0${exportName}`
		if (seen.has(key)) return undefined
		seen.add(key)
		const mod = await getModule(moduleId)
		if (!mod) return undefined
		const direct = mod.exports.get(exportName)
		if (direct?.kind === 'local') {
			return { moduleId: mod.id, localName: direct.local }
		}
		if (direct?.kind === 'reexport') {
			const next = await resolveModule(direct.source, mod.id)
			if (!next) return undefined
			return resolveExportBinding(next, direct.imported, seen)
		}
		for (const source of mod.exportAll) {
			const next = await resolveModule(source, mod.id)
			if (!next) continue
			const found = await resolveExportBinding(next, exportName, seen)
			if (found) return found
		}
		return undefined
	}

	const evaluate = async (
		moduleId: string,
		rawNode: AstNode,
		env: EvalEnv,
		depth: number,
		stack: Set<string>,
	): Promise<StaticValue> => {
		const node = unwrapExpression(rawNode) ?? rawNode
		const dynamic = (): StaticDynamic => ({ kind: 'dynamic', moduleId, node })
		if (depth > MAX_EVAL_DEPTH) return dynamic()
		const mod = await getModule(moduleId)
		if (!mod) return dynamic()

		switch (node.type) {
			case 'Literal': {
				const value = node.value
				if (typeof value === 'string') return { kind: 'primitive', value, moduleId, node }
				if (typeof value === 'number') return { kind: 'primitive', value, moduleId, node }
				if (typeof value === 'boolean') return { kind: 'primitive', value, moduleId, node }
				if (value === null) return { kind: 'primitive', value: null, moduleId, node }
				return dynamic()
			}
			case 'UnaryExpression': {
				if (node.operator === '-') {
					const arg = asNode(node.argument)
					if (!arg) return dynamic()
					const inner = await evaluate(moduleId, arg, env, depth + 1, stack)
					if (inner.kind === 'primitive' && typeof inner.value === 'number') {
						return { kind: 'primitive', value: -inner.value, moduleId, node }
					}
				}
				return dynamic()
			}
			case 'TemplateLiteral': {
				const quasis = asNodes(node.quasis)
				const expressions = asNodes(node.expressions)
				let result = ''
				for (let i = 0; i < quasis.length; i += 1) {
					const cooked = (asNode(quasis[i]?.value)?.cooked ?? '') as string
					result += cooked
					if (i < expressions.length) {
						const evaluated = await evaluate(moduleId, expressions[i]!, env, depth + 1, stack)
						if (
							evaluated.kind !== 'primitive' ||
							evaluated.value === undefined ||
							evaluated.value === null
						) {
							return dynamic()
						}
						result += String(evaluated.value)
					}
				}
				return { kind: 'primitive', value: result, moduleId, node }
			}
			case 'ConditionalExpression': {
				const testNode = asNode(node.test)
				if (!testNode) return dynamic()
				const test = await evaluate(moduleId, testNode, env, depth + 1, stack)
				if (test.kind === 'primitive') {
					const branch = asNode(test.value ? node.consequent : node.alternate)
					return branch ? evaluate(moduleId, branch, env, depth + 1, stack) : dynamic()
				}
				return dynamic()
			}
			case 'Identifier': {
				const name = typeof node.name === 'string' ? node.name : undefined
				if (!name) return dynamic()
				if (
					name === 'undefined' &&
					!env.has(name) &&
					!mod.constants.has(name) &&
					!mod.imports.has(name)
				) {
					return { kind: 'primitive', value: undefined, moduleId, node }
				}
				if (env.has(name)) return env.get(name)!
				const cycleKey = `${moduleId}\0${name}`
				if (stack.has(cycleKey)) return dynamic()
				const localFn = mod.functions.get(name)
				if (localFn) return { kind: 'function', moduleId, node: localFn }
				const localConst = mod.constants.get(name)
				if (localConst) {
					stack.add(cycleKey)
					try {
						return await evaluate(moduleId, localConst, new Map(), depth + 1, stack)
					} finally {
						stack.delete(cycleKey)
					}
				}
				const imported = mod.imports.get(name)
				if (imported && !imported.namespace) {
					const targetFile = await resolveModule(imported.source, mod.id)
					if (!targetFile) return dynamic()
					const target = await resolveExportBinding(targetFile, imported.imported, new Set())
					if (!target) return dynamic()
					const targetMod = await getModule(target.moduleId)
					if (!targetMod) return dynamic()
					const targetFn = targetMod.functions.get(target.localName)
					if (targetFn) return { kind: 'function', moduleId: target.moduleId, node: targetFn }
					const targetConst = targetMod.constants.get(target.localName)
					if (!targetConst) return dynamic()
					stack.add(cycleKey)
					try {
						return await evaluate(target.moduleId, targetConst, new Map(), depth + 1, stack)
					} finally {
						stack.delete(cycleKey)
					}
				}
				return dynamic()
			}
			case 'ArrowFunctionExpression':
			case 'FunctionExpression':
				return { kind: 'function', moduleId, node }
			case 'ObjectExpression': {
				const entries = new Map<string, StaticValue>()
				for (const prop of asNodes(node.properties)) {
					if (prop.type === 'SpreadElement') {
						const arg = asNode(prop.argument)
						if (!arg) continue
						const spread = await evaluate(moduleId, arg, env, depth + 1, stack)
						if (spread.kind === 'map') {
							for (const [k, v] of spread.entries) entries.set(k, v)
						}
						continue
					}
					if (prop.type !== 'Property' || prop.kind !== 'init' || prop.computed) continue
					const key = readPropertyKey(prop.key)
					if (key === undefined) continue
					const valueNode = asNode(prop.value)
					if (!valueNode) continue
					entries.set(key, await evaluate(moduleId, valueNode, env, depth + 1, stack))
				}
				return { kind: 'map', entries, moduleId, node }
			}
			case 'MemberExpression': {
				const objectNode = asNode(node.object)
				if (!objectNode) return dynamic()
				const base = await evaluate(moduleId, objectNode, env, depth + 1, stack)
				if (base.kind !== 'map') return dynamic()
				const propName = readMemberName(node)
				if (propName === undefined) return dynamic()
				return base.entries.get(propName) ?? { kind: 'primitive', value: undefined, moduleId, node }
			}
			case 'CallExpression': {
				const callee = unwrapExpression(asNode(node.callee))
				const args = asNodes(node.arguments)
				if (callee?.type === 'MemberExpression') {
					const method = readMemberName(callee)
					if (isWorkbenchMember(callee, mod)) {
						if (method === 'attachment') {
							return { kind: 'entry' }
						}
						if (method === 'view' || method === 'stateView' || method === 'content') {
							if (args.length !== 1) return dynamic()
							const opts = await evaluate(moduleId, args[0]!, env, depth + 1, stack)
							if (opts.kind !== 'map') return dynamic()
							return { kind: 'entry', placement: opts.entries.get('placement') }
						}
					}
					if (method === 'place' && args.length === 1) {
						const placementVal = await evaluate(moduleId, args[0]!, env, depth + 1, stack)
						return { kind: 'entry', placement: placementVal }
					}
				}
				const fn = callee ? await evaluate(moduleId, callee, env, depth + 1, stack) : dynamic()
				if (fn.kind !== 'function') return dynamic()
				const params = asNodes(fn.node.params)
				if (params.length !== args.length) return dynamic()
				const childEnv = new Map<string, StaticValue>()
				for (let i = 0; i < params.length; i += 1) {
					const param = unwrapExpression(params[i])
					if (param?.type !== 'Identifier' || typeof param.name !== 'string') return dynamic()
					childEnv.set(param.name, await evaluate(moduleId, args[i]!, env, depth + 1, stack))
				}
				const body = asNode(fn.node.body)
				if (!body) return dynamic()
				if (body.type !== 'BlockStatement') {
					return evaluate(fn.moduleId, body, childEnv, depth + 1, stack)
				}
				const statements = asNodes(body.body)
				if (statements.length !== 1 || statements[0]?.type !== 'ReturnStatement') return dynamic()
				const returned = asNode(statements[0]!.argument)
				if (!returned) return dynamic()
				return evaluate(fn.moduleId, returned, childEnv, depth + 1, stack)
			}
			default:
				return dynamic()
		}
	}

	const results: WorkbenchDefinitionIconLowering[] = []

	for (const call of defineCalls) {
		const args = asNodes(call.arguments)
		if (args.length !== 1) continue
		const optionsVal = await evaluate(rootId, args[0]!, new Map(), 0, new Set())
		if (optionsVal.kind !== 'map') continue
		const entriesVal = optionsVal.entries.get('entries')
		if (entriesVal?.kind !== 'map') continue

		const glyphPairs: Array<[string, WorkbenchIconGlyph]> = []
		const seenNames = new Set<string>()

		for (const [entryKey, entryVal] of entriesVal.entries) {
			if (entryVal.kind !== 'entry' || !entryVal.placement) continue
			const placementVal = entryVal.placement
			if (placementVal.kind !== 'map') continue

			const iconSites = extractPlacementIconSites(placementVal)
			for (const site of iconSites) {
				if (site.dynamic) {
					throw createLoweringError(
						await getModule(site.moduleId),
						site.moduleId,
						rootId,
						site.offset,
						`[workbench] ${site.field} on entry "${entryKey}" must be a static Tabler outline icon string so its glyph can be lowered at build time`,
					)
				}
				if (site.value === undefined) continue
				if (typeof site.value !== 'string') {
					throw createLoweringError(
						await getModule(site.moduleId),
						site.moduleId,
						rootId,
						site.offset,
						`[workbench] ${site.field} on entry "${entryKey}" must be a canonical kebab-case Tabler outline icon string`,
					)
				}
				const resolved = resolveWorkbenchIconGlyph(site.value)
				if (resolved.ok === false) {
					throw createLoweringError(
						await getModule(site.moduleId),
						site.moduleId,
						rootId,
						site.offset,
						`[workbench] ${resolved.message}`,
					)
				}
				if (!seenNames.has(site.value)) {
					seenNames.add(site.value)
					glyphPairs.push([site.value, resolved.glyph])
				}
			}

			const plain = toPlainStaticPlacement(placementVal)
			if (plain !== undefined) {
				try {
					parseWorkbenchPlacement(plain)
				} catch {
					// Structural placement errors are reported by runtime / semantic-lowering.
				}
			}
		}

		glyphPairs.sort(([a], [b]) => a.localeCompare(b))
		const icons: Record<string, WorkbenchIconGlyph> = {}
		for (const [name, glyph] of glyphPairs) {
			Object.defineProperty(icons, name, {
				value: glyph,
				enumerable: true,
				configurable: false,
				writable: false,
			})
		}
		results.push(
			Object.freeze({
				callStart: Number(call.start),
				callEnd: Number(call.end),
				icons: Object.freeze(icons),
			}),
		)
	}

	return results
}

type IconSite = Readonly<{
	field: 'placement.icon' | 'placement.group.icon' | 'placement.navigation.group.icon'
	moduleId: string
	offset: number
	dynamic: boolean
	value?: unknown
}>

function extractPlacementIconSites(placement: StaticMap): IconSite[] {
	const sites: IconSite[] = []
	collectIconField(placement, 'placement.icon', sites)
	const group = placement.entries.get('group')
	if (group?.kind === 'map') {
		collectIconField(group, 'placement.group.icon', sites)
	}
	const navigation = placement.entries.get('navigation')
	if (navigation?.kind === 'map') {
		const navGroup = navigation.entries.get('group')
		if (navGroup?.kind === 'map') {
			collectIconField(navGroup, 'placement.navigation.group.icon', sites)
		}
	}
	return sites
}

function collectIconField(map: StaticMap, field: IconSite['field'], sites: IconSite[]): void {
	const iconVal = map.entries.get('icon')
	if (!iconVal) return
	if (iconVal.kind === 'dynamic') {
		sites.push({
			field,
			moduleId: iconVal.moduleId,
			offset: Number(iconVal.node.start ?? 0),
			dynamic: true,
		})
		return
	}
	if (iconVal.kind !== 'primitive') {
		sites.push({
			field,
			moduleId: iconVal.kind === 'map' ? iconVal.moduleId : map.moduleId,
			offset: Number((iconVal.kind === 'map' ? iconVal.node.start : map.node.start) ?? 0),
			dynamic: true,
		})
		return
	}
	sites.push({
		field,
		moduleId: iconVal.moduleId,
		offset: Number(iconVal.node.start ?? 0),
		dynamic: false,
		value: iconVal.value,
	})
}

function toPlainStaticPlacement(value: StaticValue): unknown {
	if (value.kind === 'primitive') return value.value
	if (value.kind !== 'map') return undefined
	const out: Record<string, unknown> = {}
	for (const [k, v] of value.entries) {
		const plain = toPlainStaticPlacement(v)
		if (plain === undefined && v.kind !== 'primitive') return undefined
		if (plain !== undefined) out[k] = plain
	}
	return out
}

function createLoweringError(
	mod: ParsedModule | undefined,
	file: string,
	entryFile: string,
	offset: number,
	message: string,
): WorkbenchIconLoweringError {
	if (file !== entryFile && mod) {
		const loc = offsetToLineColumn(mod.code, offset)
		return new WorkbenchIconLoweringError({
			file,
			offset,
			message: `${message} (at ${file}:${loc.line}:${loc.column})`,
		})
	}
	return new WorkbenchIconLoweringError({ file, offset, message })
}

export function offsetToLineColumn(code: string, offset: number): { line: number; column: number } {
	let line = 1
	let lineStart = 0
	const clamped = Math.max(0, Math.min(offset, code.length))
	for (let i = 0; i < clamped; i += 1) {
		if (code.charCodeAt(i) === 10) {
			line += 1
			lineStart = i + 1
		}
	}
	return { line, column: clamped - lineStart + 1 }
}

function indexParsedModule(id: string, code: string, ast: Program): ParsedModule {
	const imports = new Map<string, ImportBinding>()
	const exports = new Map<string, ExportBinding>()
	const exportAll: string[] = []
	const constants = new Map<string, AstNode>()
	const functions = new Map<string, AstNode>()

	for (const statement of ast.body as unknown as AstNode[]) {
		switch (statement.type) {
			case 'ImportDeclaration': {
				if (statement.importKind === 'type') break
				const source = readStringLiteral(statement.source)
				if (!source) break
				for (const spec of asNodes(statement.specifiers)) {
					if (spec.importKind === 'type') continue
					const local = readIdentifierName(spec.local)
					if (!local) continue
					if (spec.type === 'ImportNamespaceSpecifier') {
						imports.set(local, { source, imported: '*', namespace: true })
					} else if (spec.type === 'ImportDefaultSpecifier') {
						imports.set(local, { source, imported: 'default', namespace: false })
					} else if (spec.type === 'ImportSpecifier') {
						const imported = readIdentifierName(spec.imported) ?? readStringLiteral(spec.imported)
						if (imported) imports.set(local, { source, imported, namespace: false })
					}
				}
				break
			}
			case 'VariableDeclaration': {
				recordVariableDeclarations(statement, constants, undefined)
				break
			}
			case 'FunctionDeclaration': {
				const name = readIdentifierName(statement.id)
				if (name) functions.set(name, statement)
				break
			}
			case 'ExportNamedDeclaration': {
				if (statement.exportKind === 'type') break
				const source = readStringLiteral(statement.source)
				if (source) {
					for (const spec of asNodes(statement.specifiers)) {
						if (spec.exportKind === 'type') continue
						const exported = readIdentifierName(spec.exported) ?? readStringLiteral(spec.exported)
						const local = readIdentifierName(spec.local) ?? readStringLiteral(spec.local)
						if (exported && local) {
							exports.set(exported, { kind: 'reexport', source, imported: local })
						}
					}
					break
				}
				const declaration = asNode(statement.declaration)
				if (declaration?.type === 'VariableDeclaration') {
					recordVariableDeclarations(declaration, constants, exports)
				} else if (declaration?.type === 'FunctionDeclaration') {
					const name = readIdentifierName(declaration.id)
					if (name) {
						functions.set(name, declaration)
						exports.set(name, { kind: 'local', local: name })
					}
				}
				for (const spec of asNodes(statement.specifiers)) {
					if (spec.exportKind === 'type') continue
					const exported = readIdentifierName(spec.exported) ?? readStringLiteral(spec.exported)
					const local = readIdentifierName(spec.local)
					if (exported && local) exports.set(exported, { kind: 'local', local })
				}
				break
			}
			case 'ExportDefaultDeclaration': {
				const declaration = asNode(statement.declaration)
				if (declaration?.type === 'FunctionDeclaration') {
					const name = readIdentifierName(declaration.id) ?? '__default__'
					functions.set(name, declaration)
					exports.set('default', { kind: 'local', local: name })
				} else if (declaration) {
					constants.set('__default__', declaration)
					exports.set('default', { kind: 'local', local: '__default__' })
				}
				break
			}
			case 'ExportAllDeclaration': {
				if (statement.exportKind === 'type') break
				const source = readStringLiteral(statement.source)
				if (source) exportAll.push(source)
				break
			}
		}
	}

	return Object.freeze({
		id: resolve(id),
		code,
		ast,
		imports,
		exports,
		exportAll,
		constants,
		functions,
	})
}

function recordVariableDeclarations(
	declaration: AstNode,
	constants: Map<string, AstNode>,
	exports: Map<string, ExportBinding> | undefined,
): void {
	for (const declarator of asNodes(declaration.declarations)) {
		const name = readIdentifierName(declarator.id)
		const init = asNode(declarator.init)
		if (name && init) {
			constants.set(name, init)
			exports?.set(name, { kind: 'local', local: name })
		}
	}
}

function collectTopLevelDefineCalls(mod: ParsedModule): AstNode[] {
	const calls: AstNode[] = []
	const maybePush = (expr: AstNode | undefined) => {
		const unwrapped = unwrapExpression(expr)
		if (unwrapped?.type !== 'CallExpression') return
		const callee = unwrapExpression(asNode(unwrapped.callee))
		if (
			callee?.type === 'MemberExpression' &&
			readMemberName(callee) === 'define' &&
			isWorkbenchMember(callee, mod)
		) {
			calls.push(unwrapped)
		}
	}
	for (const statement of mod.ast.body as unknown as AstNode[]) {
		if (statement.type === 'VariableDeclaration') {
			for (const decl of asNodes(statement.declarations)) maybePush(asNode(decl.init))
		} else if (statement.type === 'ExportNamedDeclaration') {
			const declaration = asNode(statement.declaration)
			if (declaration?.type === 'VariableDeclaration') {
				for (const decl of asNodes(declaration.declarations)) maybePush(asNode(decl.init))
			}
		} else if (statement.type === 'ExportDefaultDeclaration') {
			maybePush(asNode(statement.declaration))
		}
	}
	return calls
}

function isWorkbenchMember(member: AstNode, mod: ParsedModule): boolean {
	const objectNode = unwrapExpression(asNode(member.object))
	if (!objectNode) return false
	if (objectNode.type === 'Identifier' && typeof objectNode.name === 'string') {
		const binding = mod.imports.get(objectNode.name)
		return (
			binding?.source === WORKBENCH_PACKAGE_SOURCE &&
			!binding.namespace &&
			binding.imported === 'workbench'
		)
	}
	if (objectNode.type === 'MemberExpression' && readMemberName(objectNode) === 'workbench') {
		const ns = unwrapExpression(asNode(objectNode.object))
		if (ns?.type === 'Identifier' && typeof ns.name === 'string') {
			const binding = mod.imports.get(ns.name)
			return binding?.source === WORKBENCH_PACKAGE_SOURCE && binding.namespace
		}
	}
	return false
}

function unwrapExpression(node: AstNode | undefined): AstNode | undefined {
	let current = node
	while (
		current &&
		(current.type === 'ParenthesizedExpression' ||
			current.type === 'TSAsExpression' ||
			current.type === 'TSSatisfiesExpression' ||
			current.type === 'TSNonNullExpression' ||
			current.type === 'TSTypeAssertion')
	) {
		current = asNode(current.expression)
	}
	return current
}

function readMemberName(node: AstNode): string | undefined {
	if (!node.computed) return readIdentifierName(node.property)
	return readStringLiteral(node.property)
}

function readPropertyKey(node: unknown): string | undefined {
	return readIdentifierName(node) ?? readStringLiteral(node)
}

function readIdentifierName(node: unknown): string | undefined {
	const value = asNode(node)
	return value?.type === 'Identifier' && typeof value.name === 'string' ? value.name : undefined
}

function readStringLiteral(node: unknown): string | undefined {
	const value = asNode(node)
	return value?.type === 'Literal' && typeof value.value === 'string' ? value.value : undefined
}

function asNode(value: unknown): AstNode | undefined {
	return value && typeof value === 'object' ? (value as AstNode) : undefined
}

function asNodes(value: unknown): AstNode[] {
	return Array.isArray(value)
		? value.map(asNode).filter((item): item is AstNode => Boolean(item))
		: []
}
