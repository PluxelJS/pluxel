import { isBuiltin } from 'node:module'
import { dirname, resolve } from 'node:path'
import { visitorKeys } from 'oxc-parser'
import type { ResolverFactory } from 'oxc-resolver'
import {
	isNodeLike,
	parseStandaloneWithLang,
	readIdentifier,
	type AstNode,
	type EstreeNode,
} from '../compiler/ast'
import { readModuleImports } from '../compiler/imports'
import {
	collectFreeIdentifiers,
	collectPatternIdentifiers,
	collectStatementDefinedNames,
	lineAndColumn,
	readMutatedRootIdentifier,
	unwrapExpr,
} from './ast-scope'

export type PrebuildSourceModule = Readonly<{
	/** Physical module file path (query stripped, canonicalized). */
	id: string
	/** Transformed JavaScript/TypeScript source of the module in the current compilation. */
	code: string
}>

export type SlicedModule = Readonly<{
	virtualId: string
	originId: string
	code: string
	/** True when the extracted slice directly references `import.meta.pluxel`. */
	mentionsPluxelMeta: boolean
}>

type SliceUnit = {
	readonly code: string
	readonly defines: ReadonlySet<string>
	readonly refs: ReadonlySet<string>
	/** Root object identifier mutated by a top-level expression statement (e.g. `tree.extra = spec;`). */
	readonly mutatesRoot?: string
}

type HelperRef = Readonly<{
	directNames: ReadonlySet<string>
	namespaceProps: ReadonlyMap<string, ReadonlySet<string>>
}>

const NON_PURE_CALL_NAMES = new Set([
	'defineApplication',
	'defineHostApplication',
	'startHost',
	'runHostApplication',
	'createHost',
	'startEmbeddedHost',
	'createEmbeddedHost',
	'startWorkerHost',
	'createWorkerHost',
	'__setPluginDefinition',
	'__bindApplicationPrebuild',
])

const MAX_FACTORY_HOPS = 8

function resolveImportTarget(
	importerId: string,
	specifier: string,
	resolver: ResolverFactory,
): string | undefined {
	if (
		specifier.startsWith('node:') ||
		specifier.startsWith('cloudflare:') ||
		isBuiltin(specifier)
	) {
		return undefined
	}
	const hit = resolver.sync(dirname(importerId), specifier).path
	return hit ? resolve(hit) : undefined
}

function collectModuleHelperBindings(
	astBody: readonly EstreeNode[],
	moduleId: string,
	directSources: ReadonlySet<string>,
	importedName: string,
	exportedFactories: ReadonlyMap<string, ReadonlySet<string>>,
	resolver: ResolverFactory,
): HelperRef {
	const directNames = new Set<string>()
	const namespaceProps = new Map<string, Set<string>>()

	const addNsProp = (ns: string, prop: string) => {
		let set = namespaceProps.get(ns)
		if (!set) {
			set = new Set()
			namespaceProps.set(ns, set)
		}
		set.add(prop)
	}

	for (const rawStmt of astBody) {
		const stmt = rawStmt as unknown as AstNode
		if (stmt.type !== 'ImportDeclaration' || stmt.importKind === 'type') continue
		const src = String((stmt.source as { value?: unknown })?.value ?? '')
		if (!src) continue

		const isDirectSource = directSources.has(src)
		let factoryExports: ReadonlySet<string> | undefined
		if (!isDirectSource && exportedFactories.size > 0) {
			const targetId = resolveImportTarget(moduleId, src, resolver)
			if (targetId) factoryExports = exportedFactories.get(targetId)
		}
		if (!isDirectSource && !factoryExports) continue

		for (const spec of (stmt.specifiers as AstNode[] | undefined) ?? []) {
			if (spec.type === 'ImportSpecifier') {
				if (spec.importKind === 'type') continue
				const importedNode = spec.imported as AstNode
				const imported =
					importedNode.type === 'Identifier'
						? String(importedNode.name ?? '')
						: String(importedNode.value ?? '')
				const local = readIdentifier(spec.local as AstNode)
				if (!local) continue
				if ((isDirectSource && imported === importedName) || factoryExports?.has(imported)) {
					directNames.add(local)
				}
			} else if (spec.type === 'ImportDefaultSpecifier') {
				const local = readIdentifier(spec.local as AstNode)
				if (local && factoryExports?.has('default')) {
					directNames.add(local)
				}
			} else if (spec.type === 'ImportNamespaceSpecifier') {
				const local = readIdentifier(spec.local as AstNode)
				if (!local) continue
				if (isDirectSource) addNsProp(local, importedName)
				if (factoryExports) {
					for (const name of factoryExports) addNsProp(local, name)
				}
			}
		}
	}

	return { directNames, namespaceProps }
}

function isMatchingHelperCall(
	rawNode: unknown,
	helpers: HelperRef,
	localFactories?: ReadonlySet<string>,
	shadowed?: ReadonlySet<string>,
): boolean {
	const node = unwrapExpr(rawNode as AstNode | undefined)
	if (!node || node.type !== 'CallExpression' || node.optional) return false
	const callee = unwrapExpr(node.callee as AstNode)
	if (!callee) return false
	if (callee.type === 'Identifier') {
		const name = readIdentifier(callee)
		if (!name || shadowed?.has(name)) return false
		return helpers.directNames.has(name) || Boolean(localFactories?.has(name))
	}
	if (callee.type === 'MemberExpression' && !callee.computed && !callee.optional) {
		const obj = readIdentifier(unwrapExpr(callee.object as AstNode))
		const prop = readIdentifier(callee.property as AstNode)
		if (!obj || !prop || shadowed?.has(obj)) return false
		return Boolean(helpers.namespaceProps.get(obj)?.has(prop))
	}
	return false
}

function nodeContainsUnshadowedHelperCall(
	root: EstreeNode,
	helpers: HelperRef,
	localFactories?: ReadonlySet<string>,
	initialShadowed: ReadonlySet<string> = new Set(),
): boolean {
	let found = false
	const walk = (node: EstreeNode, shadowed: ReadonlySet<string>): void => {
		if (found) return
		if (
			node.type === 'CallExpression' &&
			isMatchingHelperCall(node, helpers, localFactories, shadowed)
		) {
			found = true
			return
		}
		if (
			node.type === 'FunctionDeclaration' ||
			node.type === 'FunctionExpression' ||
			node.type === 'ArrowFunctionExpression'
		) {
			const next = new Set(shadowed)
			const fn = node as unknown as AstNode
			const id = readIdentifier(fn.id as AstNode | undefined)
			if (id) next.add(id)
			for (const p of (fn.params as AstNode[] | undefined) ?? []) collectPatternIdentifiers(p, next)
			const body = fn.body as EstreeNode | undefined
			if (body) walk(body, next)
			return
		}
		if (node.type === 'BlockStatement') {
			const next = new Set(shadowed)
			const body = ((node as unknown as AstNode).body as EstreeNode[] | undefined) ?? []
			for (const child of body) collectStatementDefinedNames(child, next)
			for (const child of body) walk(child, next)
			return
		}
		const keys = visitorKeys[node.type]
		if (!keys) return
		for (const key of keys) {
			const value = node[key]
			if (Array.isArray(value)) {
				for (const item of value) {
					if (isNodeLike(item)) walk(item, shadowed)
				}
			} else if (isNodeLike(value)) {
				walk(value, shadowed)
			}
		}
	}
	walk(root, initialShadowed)
	return found
}

function discoverLocalFactoryFunctions(
	astBody: readonly EstreeNode[],
	helpers: HelperRef,
): Set<string> {
	const localFactories = new Set<string>()
	const candidates: Array<{ name: string; fnNode: EstreeNode }> = []
	for (const rawStmt of astBody) {
		const stmt = rawStmt as unknown as AstNode
		const target =
			stmt.type === 'ExportNamedDeclaration' && stmt.declaration
				? (stmt.declaration as AstNode)
				: stmt
		if (target.type === 'FunctionDeclaration') {
			const name = readIdentifier(target.id as AstNode | undefined)
			if (name) candidates.push({ name, fnNode: target as unknown as EstreeNode })
		} else if (target.type === 'VariableDeclaration') {
			for (const decl of (target.declarations as AstNode[] | undefined) ?? []) {
				const name = readIdentifier(decl.id as AstNode | undefined)
				const init = unwrapExpr(decl.init as AstNode | undefined)
				if (
					name &&
					init &&
					(init.type === 'ArrowFunctionExpression' || init.type === 'FunctionExpression')
				) {
					candidates.push({ name, fnNode: init as unknown as EstreeNode })
				}
			}
		}
	}

	let changed = true
	let rounds = 0
	while (changed && rounds < MAX_FACTORY_HOPS) {
		changed = false
		rounds++
		for (const { name, fnNode } of candidates) {
			if (localFactories.has(name)) continue
			if (nodeContainsUnshadowedHelperCall(fnNode, helpers, localFactories)) {
				localFactories.add(name)
				changed = true
			}
		}
	}
	return localFactories
}

/**
 * Propagate exported declaration factories across reachable modules (including `export *` barrels).
 * Uses a reverse-importer frontier after hop 1 so multi-hop propagation only parses modules that
 * actually import a newly discovered factory module.
 */
export function discoverDerivedFactories(
	modules: readonly PrebuildSourceModule[],
	directSources: ReadonlySet<string>,
	importedName: string,
	resolver: ResolverFactory,
): Map<string, Set<string>> {
	const exportedFactories = new Map<string, Set<string>>()
	const astCache = new Map<string, readonly EstreeNode[] | null>()
	const moduleById = new Map<string, PrebuildSourceModule>()
	for (const mod of modules) {
		moduleById.set(resolve(mod.id), mod)
	}

	const getBody = (mod: PrebuildSourceModule): readonly EstreeNode[] | null => {
		const id = resolve(mod.id)
		if (astCache.has(id)) return astCache.get(id)!
		const ast = parseStandaloneWithLang(mod.code, id)
		const body = ast ? (ast.body as unknown as readonly EstreeNode[]) : null
		astCache.set(id, body)
		return body
	}

	const addFactory = (moduleId: string, exportName: string): boolean => {
		let set = exportedFactories.get(moduleId)
		if (!set) {
			set = new Set()
			exportedFactories.set(moduleId, set)
		}
		if (set.has(exportName)) return false
		set.add(exportName)
		return true
	}

	const inspectModule = (mod: PrebuildSourceModule): boolean => {
		const id = resolve(mod.id)
		const body = getBody(mod)
		if (!body) return false

		const helpers = collectModuleHelperBindings(
			body,
			id,
			directSources,
			importedName,
			exportedFactories,
			resolver,
		)
		const localFactories =
			helpers.directNames.size > 0 || helpers.namespaceProps.size > 0
				? discoverLocalFactoryFunctions(body, helpers)
				: new Set<string>()

		let moduleChanged = false
		for (const rawStmt of body) {
			const stmt = rawStmt as unknown as AstNode
			if (stmt.type === 'ExportAllDeclaration') {
				if (stmt.exported) continue
				const src = String((stmt.source as { value?: unknown })?.value ?? '')
				if (!src) continue
				const isDirect = directSources.has(src)
				const targetId = isDirect ? undefined : resolveImportTarget(id, src, resolver)
				const targetFactories = targetId ? exportedFactories.get(targetId) : undefined
				if (isDirect) {
					if (addFactory(id, importedName)) moduleChanged = true
				}
				if (targetFactories) {
					for (const exported of targetFactories) {
						if (exported === 'default') continue
						if (addFactory(id, exported)) moduleChanged = true
					}
				}
				continue
			}
			if (stmt.type === 'ExportNamedDeclaration') {
				if (stmt.source) {
					const src = String((stmt.source as { value?: unknown }).value ?? '')
					const isDirect = directSources.has(src)
					const targetId = isDirect ? undefined : resolveImportTarget(id, src, resolver)
					const targetFactories = targetId ? exportedFactories.get(targetId) : undefined
					if (isDirect || targetFactories) {
						for (const spec of (stmt.specifiers as AstNode[] | undefined) ?? []) {
							const local = readIdentifier(spec.local as AstNode)
							const exported = readIdentifier(spec.exported as AstNode)
							if (!local || !exported) continue
							if ((isDirect && local === importedName) || targetFactories?.has(local)) {
								if (addFactory(id, exported)) moduleChanged = true
							}
						}
					}
					continue
				}
				if (stmt.declaration) {
					const decl = stmt.declaration as AstNode
					if (decl.type === 'FunctionDeclaration') {
						const name = readIdentifier(decl.id as AstNode | undefined)
						if (name && localFactories.has(name)) {
							if (addFactory(id, name)) moduleChanged = true
						}
					} else if (decl.type === 'VariableDeclaration') {
						for (const item of (decl.declarations as AstNode[] | undefined) ?? []) {
							const name = readIdentifier(item.id as AstNode | undefined)
							if (name && localFactories.has(name)) {
								if (addFactory(id, name)) moduleChanged = true
							}
						}
					}
				} else {
					for (const spec of (stmt.specifiers as AstNode[] | undefined) ?? []) {
						const local = readIdentifier(spec.local as AstNode)
						const exported = readIdentifier(spec.exported as AstNode)
						if (
							local &&
							exported &&
							(helpers.directNames.has(local) || localFactories.has(local))
						) {
							if (addFactory(id, exported)) moduleChanged = true
						}
					}
				}
			} else if (stmt.type === 'ExportDefaultDeclaration') {
				const decl = unwrapExpr(stmt.declaration as AstNode | undefined)
				if (!decl) continue
				if (
					(decl.type === 'FunctionDeclaration' ||
						decl.type === 'FunctionExpression' ||
						decl.type === 'ArrowFunctionExpression') &&
					(helpers.directNames.size > 0 || helpers.namespaceProps.size > 0) &&
					nodeContainsUnshadowedHelperCall(decl as unknown as EstreeNode, helpers, localFactories)
				) {
					if (addFactory(id, 'default')) moduleChanged = true
				} else if (decl.type === 'Identifier') {
					const name = readIdentifier(decl)
					if (name && (helpers.directNames.has(name) || localFactories.has(name))) {
						if (addFactory(id, 'default')) moduleChanged = true
					}
				}
			}
		}
		return moduleChanged
	}

	// Hop 1: only inspect modules referencing directSources or importedName.
	let dirtyModules = new Set<string>()
	for (const mod of modules) {
		let relevant = mod.code.includes(importedName)
		if (!relevant) {
			for (const s of directSources) {
				if (mod.code.includes(s)) {
					relevant = true
					break
				}
			}
		}
		if (!relevant) continue
		if (inspectModule(mod)) {
			dirtyModules.add(resolve(mod.id))
		}
	}

	if (dirtyModules.size === 0) return exportedFactories

	// Lazily build reverse-importer graph only when at least one derived factory exists.
	const reverseImporters = new Map<string, Set<string>>()
	for (const mod of modules) {
		if (!mod.code.includes('from')) continue
		const importerId = resolve(mod.id)
		const parsed = readModuleImports(mod.code, importerId)
		if (!parsed) continue
		if (!astCache.has(importerId)) {
			astCache.set(importerId, parsed.parsed.program.body as unknown as readonly EstreeNode[])
		}
		for (const imp of parsed.imports) {
			if (imp.typeOnly || directSources.has(imp.specifier)) continue
			const targetId = resolveImportTarget(importerId, imp.specifier, resolver)
			if (!targetId) continue
			let set = reverseImporters.get(targetId)
			if (!set) {
				set = new Set()
				reverseImporters.set(targetId, set)
			}
			set.add(importerId)
		}
	}

	let hops = 1
	while (dirtyModules.size > 0 && hops < MAX_FACTORY_HOPS) {
		hops++
		const candidates = new Set<string>()
		for (const targetId of dirtyModules) {
			const importers = reverseImporters.get(targetId)
			if (!importers) continue
			for (const importerId of importers) candidates.add(importerId)
		}
		const nextDirty = new Set<string>()
		for (const importerId of candidates) {
			const mod = moduleById.get(importerId)
			if (!mod) continue
			if (inspectModule(mod)) nextDirty.add(importerId)
		}
		dirtyModules = nextDirty
	}

	return exportedFactories
}

function findInvalidDynamicHelperCall(
	astBody: readonly EstreeNode[],
	helpers: HelperRef,
	localFactories: ReadonlySet<string>,
	topLevelTargetCallNodes: ReadonlySet<unknown>,
	exportedFactoryFunctionNodes: ReadonlySet<unknown>,
	usedLocalFactoryNames: ReadonlySet<string>,
	localFactoryNodesByName: ReadonlyMap<string, unknown>,
): { start: number } | undefined {
	const allowedFunctionNodes = new Set<unknown>(exportedFactoryFunctionNodes)
	for (const name of usedLocalFactoryNames) {
		const fnNode = localFactoryNodesByName.get(name)
		if (fnNode) allowedFunctionNodes.add(fnNode)
	}

	const topShadowed = new Set<string>()
	for (const stmt of astBody) {
		if (stmt.type !== 'ImportDeclaration') {
			collectStatementDefinedNames(stmt, topShadowed, true)
		}
	}

	let invalid: { start: number } | undefined
	const walk = (
		node: EstreeNode,
		shadowed: ReadonlySet<string>,
		inAllowedFactory: boolean,
	): void => {
		if (invalid) return
		if (topLevelTargetCallNodes.has(node)) return
		if (allowedFunctionNodes.has(node)) {
			const fn = node as unknown as AstNode
			const next = new Set(shadowed)
			const id = readIdentifier(fn.id as AstNode | undefined)
			if (id) next.add(id)
			for (const p of (fn.params as AstNode[] | undefined) ?? []) collectPatternIdentifiers(p, next)
			const body = fn.body as EstreeNode | undefined
			if (body) walk(body, next, true)
			return
		}
		if (node.type === 'ClassDeclaration' || node.type === 'ClassExpression') {
			const body = (node as unknown as AstNode).body as EstreeNode | undefined
			if (body) walk(body, shadowed, false)
			return
		}
		if (
			node.type === 'CallExpression' &&
			isMatchingHelperCall(node, helpers, localFactories, shadowed)
		) {
			if (!inAllowedFactory) {
				invalid = { start: Number((node as unknown as AstNode).start ?? 0) }
				return
			}
		}
		if (
			node.type === 'FunctionDeclaration' ||
			node.type === 'FunctionExpression' ||
			node.type === 'ArrowFunctionExpression'
		) {
			const fn = node as unknown as AstNode
			const next = new Set(shadowed)
			const id = readIdentifier(fn.id as AstNode | undefined)
			if (id) next.add(id)
			for (const p of (fn.params as AstNode[] | undefined) ?? []) collectPatternIdentifiers(p, next)
			const body = fn.body as EstreeNode | undefined
			if (body) walk(body, next, inAllowedFactory)
			return
		}
		if (node.type === 'BlockStatement') {
			const next = new Set(shadowed)
			const body = ((node as unknown as AstNode).body as EstreeNode[] | undefined) ?? []
			for (const child of body) collectStatementDefinedNames(child, next)
			for (const child of body) walk(child, next, inAllowedFactory)
			return
		}
		const keys = visitorKeys[node.type]
		if (!keys) return
		for (const key of keys) {
			const value = node[key]
			if (Array.isArray(value)) {
				for (const item of value) {
					if (isNodeLike(item)) walk(item, shadowed, inAllowedFactory)
				}
			} else if (isNodeLike(value)) {
				walk(value, shadowed, inAllowedFactory)
			}
		}
	}

	for (const stmt of astBody) {
		if (stmt.type === 'ImportDeclaration') continue
		walk(stmt, topShadowed, false)
		if (invalid) return invalid
	}
	return undefined
}

function isPureDeclarativeModule(astBody: readonly EstreeNode[]): boolean {
	for (const rawStmt of astBody) {
		const stmt = rawStmt as unknown as AstNode
		if (stmt.type === 'ImportDeclaration') continue
		if (stmt.type === 'ExportAllDeclaration') continue
		if (stmt.type === 'ClassDeclaration') return false
		if (stmt.type === 'ExportNamedDeclaration') {
			const inner = stmt.declaration as AstNode | undefined
			if (inner?.type === 'ClassDeclaration') return false
		}
		if (stmt.type === 'ExportDefaultDeclaration') {
			const decl = unwrapExpr(stmt.declaration as AstNode | undefined)
			if (decl?.type === 'ClassDeclaration' || decl?.type === 'ClassExpression') return false
		}
		let unsafe = false
		const inspect = (node: EstreeNode, depth: number): void => {
			if (unsafe) return
			if (depth === 0 && node.type === 'AwaitExpression') {
				unsafe = true
				return
			}
			if (
				node.type === 'FunctionDeclaration' ||
				node.type === 'FunctionExpression' ||
				node.type === 'ArrowFunctionExpression'
			) {
				return
			}
			if (node.type === 'ClassDeclaration' || node.type === 'ClassExpression') {
				unsafe = true
				return
			}
			if (node.type === 'CallExpression') {
				const callee = unwrapExpr((node as unknown as AstNode).callee as AstNode)
				const directName = callee?.type === 'Identifier' ? readIdentifier(callee) : undefined
				const propName =
					callee?.type === 'MemberExpression' && !callee.computed
						? readIdentifier(callee.property as AstNode)
						: undefined
				if (
					(directName && NON_PURE_CALL_NAMES.has(directName)) ||
					(propName && NON_PURE_CALL_NAMES.has(propName))
				) {
					unsafe = true
					return
				}
			}
			const keys = visitorKeys[node.type]
			if (!keys) return
			for (const key of keys) {
				const value = node[key]
				if (Array.isArray(value)) {
					for (const item of value) {
						if (isNodeLike(item)) inspect(item, depth)
					}
				} else if (isNodeLike(value)) {
					inspect(value, depth)
				}
			}
		}
		inspect(rawStmt, 0)
		if (unsafe) return false
	}
	return true
}

function containsPluxelMetaReference(code: string, id: string): boolean {
	if (!code.includes('import.meta') || !code.includes('pluxel')) return false
	const ast = parseStandaloneWithLang(code, id)
	if (!ast) return true
	let found = false
	const walk = (node: EstreeNode): void => {
		if (found) return
		if (node.type === 'MemberExpression' && !node.computed) {
			const obj = unwrapExpr(node.object as unknown as AstNode)
			const prop = readIdentifier(node.property as unknown as AstNode)
			if (obj?.type === 'MetaProperty' && prop === 'pluxel') {
				found = true
				return
			}
		}
		const keys = visitorKeys[node.type]
		if (!keys) return
		for (const key of keys) {
			const value = node[key]
			if (Array.isArray(value)) {
				for (const item of value) {
					if (isNodeLike(item)) walk(item)
				}
			} else if (isNodeLike(value)) {
				walk(value)
			}
		}
	}
	walk(ast as unknown as EstreeNode)
	return found
}

export function extractModuleDeclarations(
	code: string,
	id: string,
	directSources: ReadonlySet<string>,
	importedName: string,
	exportedFactories: ReadonlyMap<string, ReadonlySet<string>>,
	resolver: ResolverFactory,
): Readonly<{ code: string; mentionsPluxelMeta: boolean }> | undefined {
	const ast = parseStandaloneWithLang(code, id)
	if (!ast) return undefined
	const body = ast.body as unknown as readonly EstreeNode[]

	const helpers = collectModuleHelperBindings(
		body,
		id,
		directSources,
		importedName,
		exportedFactories,
		resolver,
	)
	if (helpers.directNames.size === 0 && helpers.namespaceProps.size === 0) return undefined

	const localFactories = discoverLocalFactoryFunctions(body, helpers)

	const importUnits: Array<{ code: string; localNames: Set<string> }> = []
	for (const rawStmt of body) {
		const stmt = rawStmt as unknown as AstNode
		if (stmt.type !== 'ImportDeclaration' || stmt.importKind === 'type') continue
		const localNames = new Set<string>()
		for (const spec of (stmt.specifiers as AstNode[] | undefined) ?? []) {
			if (spec.type === 'ImportSpecifier' && spec.importKind === 'type') continue
			const local = readIdentifier(spec.local as AstNode)
			if (local) localNames.add(local)
		}
		if (localNames.size > 0) {
			importUnits.push({
				code: code.slice(Number(stmt.start), Number(stmt.end)),
				localNames,
			})
		}
	}

	const units: SliceUnit[] = []
	const targetNames: string[] = []
	const topLevelTargetCallNodes = new Set<unknown>()
	const exportedFactoryFunctionNodes = new Set<unknown>()
	const localFactoryNodesByName = new Map<string, unknown>()
	let syntheticCounter = 0
	let hasDefaultTarget = false

	const exportedFactoryNames = new Set<string>()
	for (const rawStmt of body) {
		const stmt = rawStmt as unknown as AstNode
		if (stmt.type === 'ExportNamedDeclaration' && !stmt.declaration && !stmt.source) {
			for (const spec of (stmt.specifiers as AstNode[] | undefined) ?? []) {
				const local = readIdentifier(spec.local as AstNode)
				if (local && localFactories.has(local)) exportedFactoryNames.add(local)
			}
		} else if (stmt.type === 'ExportDefaultDeclaration') {
			const decl = unwrapExpr(stmt.declaration as AstNode | undefined)
			const name = decl?.type === 'Identifier' ? readIdentifier(decl) : undefined
			if (name && localFactories.has(name)) exportedFactoryNames.add(name)
		}
	}

	const registerFactoryNode = (name: string, fnNode: unknown, isExported: boolean) => {
		if (!localFactories.has(name)) return
		localFactoryNodesByName.set(name, fnNode)
		if (isExported || exportedFactoryNames.has(name)) exportedFactoryFunctionNodes.add(fnNode)
	}

	const pushVariableDeclaration = (varDecl: AstNode, isExported: boolean): void => {
		const kind = String(varDecl.kind ?? 'const')
		const declarations = (varDecl.declarations as AstNode[] | undefined) ?? []
		for (const decl of declarations) {
			const idNode = decl.id as AstNode
			const initNode = decl.init as AstNode | undefined
			const unwrappedInit = unwrapExpr(initNode)
			const defines = new Set<string>()
			collectPatternIdentifiers(idNode, defines)
			const refs = new Set<string>()
			if (initNode) collectFreeIdentifiers(initNode as unknown as EstreeNode, refs, defines)

			const directId = readIdentifier(idNode)
			if (
				directId &&
				unwrappedInit &&
				(unwrappedInit.type === 'ArrowFunctionExpression' ||
					unwrappedInit.type === 'FunctionExpression')
			) {
				registerFactoryNode(directId, unwrappedInit, isExported)
			}

			const declSlice = code.slice(Number(decl.start), Number(decl.end))
			units.push({
				code: `${kind} ${declSlice};`,
				defines,
				refs,
			})
			if (unwrappedInit && isMatchingHelperCall(unwrappedInit, helpers, localFactories)) {
				topLevelTargetCallNodes.add(unwrappedInit)
				if (directId) {
					targetNames.push(directId)
				} else {
					const temp = `__pluxel_target_${syntheticCounter++}`
					const exprCode = code.slice(Number(initNode!.start), Number(initNode!.end))
					const exprRefs = new Set<string>()
					collectFreeIdentifiers(initNode as unknown as EstreeNode, exprRefs)
					units.push({
						code: `const ${temp} = ${exprCode};`,
						defines: new Set([temp]),
						refs: exprRefs,
					})
					targetNames.push(temp)
				}
			}
		}
	}

	for (const rawStmt of body) {
		const stmt = rawStmt as unknown as AstNode
		if (stmt.type === 'ImportDeclaration') continue
		if (stmt.type === 'ExportNamedDeclaration') {
			const inner = stmt.declaration as AstNode | undefined
			if (!inner) continue
			if (inner.type === 'VariableDeclaration') {
				pushVariableDeclaration(inner, true)
				continue
			}
			if (inner.type === 'FunctionDeclaration' || inner.type === 'ClassDeclaration') {
				const name = readIdentifier(inner.id as AstNode | undefined)
				if (!name) continue
				if (inner.type === 'FunctionDeclaration') registerFactoryNode(name, inner, true)
				const refs = new Set<string>()
				collectFreeIdentifiers(inner as unknown as EstreeNode, refs, new Set([name]))
				units.push({
					code: code.slice(Number(inner.start), Number(inner.end)),
					defines: new Set([name]),
					refs,
				})
			}
			continue
		}
		if (stmt.type === 'ExportDefaultDeclaration') {
			const decl = unwrapExpr(stmt.declaration as AstNode | undefined)
			if (decl && isMatchingHelperCall(decl, helpers, localFactories)) {
				topLevelTargetCallNodes.add(decl)
				hasDefaultTarget = true
				const temp = `__pluxel_target_${syntheticCounter++}`
				const exprRefs = new Set<string>()
				collectFreeIdentifiers(decl as unknown as EstreeNode, exprRefs)
				units.push({
					code: `const ${temp} = ${code.slice(Number(decl.start), Number(decl.end))};`,
					defines: new Set([temp]),
					refs: exprRefs,
				})
				targetNames.push(temp)
			} else if (
				decl &&
				(decl.type === 'FunctionDeclaration' ||
					decl.type === 'FunctionExpression' ||
					decl.type === 'ArrowFunctionExpression') &&
				nodeContainsUnshadowedHelperCall(decl as unknown as EstreeNode, helpers, localFactories)
			) {
				exportedFactoryFunctionNodes.add(decl)
			}
			continue
		}
		if (stmt.type === 'VariableDeclaration') {
			pushVariableDeclaration(stmt, false)
			continue
		}
		if (stmt.type === 'FunctionDeclaration' || stmt.type === 'ClassDeclaration') {
			const name = readIdentifier(stmt.id as AstNode | undefined)
			if (!name) continue
			if (stmt.type === 'FunctionDeclaration') registerFactoryNode(name, stmt, false)
			const refs = new Set<string>()
			collectFreeIdentifiers(stmt as unknown as EstreeNode, refs, new Set([name]))
			units.push({
				code: code.slice(Number(stmt.start), Number(stmt.end)),
				defines: new Set([name]),
				refs,
			})
			continue
		}
		if (stmt.type === 'ExpressionStatement') {
			const expr = unwrapExpr(stmt.expression as AstNode | undefined)
			if (expr && isMatchingHelperCall(expr, helpers, localFactories)) {
				topLevelTargetCallNodes.add(expr)
				const temp = `__pluxel_target_${syntheticCounter++}`
				const exprRefs = new Set<string>()
				collectFreeIdentifiers(expr as unknown as EstreeNode, exprRefs)
				units.push({
					code: `const ${temp} = ${code.slice(Number(expr.start), Number(expr.end))};`,
					defines: new Set([temp]),
					refs: exprRefs,
				})
				targetNames.push(temp)
			} else {
				const mutatedRoot = readMutatedRootIdentifier(expr)
				if (mutatedRoot) {
					const exprRefs = new Set<string>()
					collectFreeIdentifiers(expr as unknown as EstreeNode, exprRefs)
					units.push({
						code: code.slice(Number(stmt.start), Number(stmt.end)),
						defines: new Set(),
						refs: exprRefs,
						mutatesRoot: mutatedRoot,
					})
				}
			}
		}
	}

	const providerBySymbol = new Map<string, number>()
	const mutatorsByRoot = new Map<string, number[]>()
	for (let i = 0; i < units.length; i++) {
		const unit = units[i]!
		for (const def of unit.defines) {
			if (!providerBySymbol.has(def)) providerBySymbol.set(def, i)
		}
		if (unit.mutatesRoot) {
			let list = mutatorsByRoot.get(unit.mutatesRoot)
			if (!list) {
				list = []
				mutatorsByRoot.set(unit.mutatesRoot, list)
			}
			list.push(i)
		}
	}

	const neededUnits = new Set<number>()
	const neededSymbols = new Set<string>(targetNames)
	const symbolQueue = [...targetNames]
	const enqueueUnit = (unitIdx: number) => {
		if (neededUnits.has(unitIdx)) return
		neededUnits.add(unitIdx)
		for (const ref of units[unitIdx]!.refs) {
			if (!neededSymbols.has(ref)) {
				neededSymbols.add(ref)
				symbolQueue.push(ref)
			}
		}
	}

	while (symbolQueue.length > 0) {
		const sym = symbolQueue.pop()!
		const unitIdx = providerBySymbol.get(sym)
		if (unitIdx !== undefined) enqueueUnit(unitIdx)
		const mutators = mutatorsByRoot.get(sym)
		if (mutators) {
			for (const mutIdx of mutators) enqueueUnit(mutIdx)
		}
	}

	const usedLocalFactories = new Set<string>()
	for (const sym of neededSymbols) {
		if (localFactories.has(sym)) usedLocalFactories.add(sym)
	}

	const invalidCall = findInvalidDynamicHelperCall(
		body,
		helpers,
		localFactories,
		topLevelTargetCallNodes,
		exportedFactoryFunctionNodes,
		usedLocalFactories,
		localFactoryNodesByName,
	)
	if (invalidCall) {
		const { line, col } = lineAndColumn(code, invalidCall.start)
		throw new Error(
			`[pluxel:prebuild] Non-extractable ${importedName}() call at ${id}:${line}:${col}. ` +
				`Declare ${importedName}() at module top level (or via a pure factory invoked at module top level) so AOT prebuild can extract it deterministically.`,
		)
	}

	if (targetNames.length === 0) return undefined

	let sliceCode: string
	if (!hasDefaultTarget && syntheticCounter === 0 && isPureDeclarativeModule(body)) {
		sliceCode = `${code}\nexport const __pluxel_extracted = [${targetNames.join(', ')}];\n`
	} else {
		const keptImports = importUnits
			.filter((imp) => {
				for (const local of imp.localNames) {
					if (neededSymbols.has(local)) return true
				}
				return false
			})
			.map((imp) => imp.code)
		const keptStatements = [...neededUnits].sort((a, b) => a - b).map((idx) => units[idx]!.code)
		sliceCode = [
			...keptImports,
			...keptStatements,
			`export const __pluxel_extracted = [${targetNames.join(', ')}];`,
		].join('\n')
	}

	return {
		code: sliceCode,
		mentionsPluxelMeta: containsPluxelMetaReference(sliceCode, id),
	}
}
