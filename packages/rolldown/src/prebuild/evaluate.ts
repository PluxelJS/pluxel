import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { HostTarget } from '@pluxel/core/plugin-targets'
import { visitorKeys } from 'oxc-parser'
import { ResolverFactory } from 'oxc-resolver'
import { rolldown } from 'rolldown'
import { sourceExtensionAliases } from '../artifacts/node-module-imports'
import {
	isNodeLike,
	parseStandaloneWithLang,
	readIdentifier,
	type AstNode,
	type EstreeNode,
} from '../compiler/ast'
import { i18nRolldownPlugin } from '../i18n/rolldown-plugin'
import { createPluxelTargetOnlyDefine } from '../targets/runtime-meta'
import type { PluxelExtractCallsOptions, PluxelPrebuildModule } from './types'

type SliceUnit = {
	readonly code: string
	readonly defines: ReadonlySet<string>
	readonly refs: ReadonlySet<string>
}

type SlicedModule = {
	readonly virtualId: string
	readonly originId: string
	readonly code: string
}

export type PrebuildHostResolve = (
	source: string,
	importer?: string,
) => Promise<{ readonly id: string; readonly external: boolean } | null>

export type PrebuildGraphEnvironment = Readonly<{
	target?: HostTarget
	allModulesById?: ReadonlyMap<string, string>
	hostResolve?: PrebuildHostResolve
}>

const isSourceRuntime = import.meta.url.endsWith('.ts')

function createPrebuildFrameworkResolver(): ResolverFactory {
	return new ResolverFactory({
		conditionNames: isSourceRuntime
			? ['@pluxel/source', 'development', 'node', 'import', 'module', 'default']
			: ['node', 'import', 'module', 'default'],
		mainFields: ['module', 'main'],
		extensions: isSourceRuntime
			? ['.ts', '.tsx', '.mts', '.mjs', '.js', '.jsx', '.cjs', '.json']
			: ['.mjs', '.js', '.mts', '.ts', '.tsx', '.jsx', '.cjs', '.json'],
		extensionAlias: sourceExtensionAliases,
	})
}

function resolveFrameworkSpecifier(
	resolver: ResolverFactory,
	root: string,
	specifier: string,
	baseDir?: string,
): string | undefined {
	if (isSourceRuntime) {
		const pkgSegment = specifier.startsWith('@pluxel/')
			? specifier.slice('@pluxel/'.length).split('/', 1)[0]
			: undefined
		const siblingPkgRoot = pkgSegment
			? resolve(import.meta.dirname, '../../..', pkgSegment)
			: undefined
		return (
			(siblingPkgRoot ? resolver.sync(siblingPkgRoot, specifier).path : undefined) ??
			resolver.sync(import.meta.dirname, specifier).path ??
			(baseDir ? resolver.sync(baseDir, specifier).path : undefined) ??
			resolver.sync(root, specifier).path
		)
	}
	return (
		resolver.sync(root, specifier).path ??
		(baseDir ? resolver.sync(baseDir, specifier).path : undefined) ??
		resolver.sync(import.meta.dirname, specifier).path
	)
}

export async function importModuleFromPrebuildRoot<T = Record<string, unknown>>(
	root: string,
	specifier: string,
): Promise<T> {
	const resolver = createPrebuildFrameworkResolver()
	const hit = resolveFrameworkSpecifier(resolver, root, specifier)
	if (!hit) {
		throw new Error(`[pluxel:prebuild] Could not resolve "${specifier}" from ${root}`)
	}
	return (await import(pathToFileURL(hit).href)) as T
}

export async function evaluateTopLevelCalls<T = unknown>(
	root: string,
	modules: readonly PluxelPrebuildModule[],
	options: PluxelExtractCallsOptions,
	graph?: PrebuildGraphEnvironment,
): Promise<readonly T[]> {
	const { sources, importedName } = options
	if (!Array.isArray(sources) || sources.length === 0 || !importedName) {
		throw new TypeError(
			'[pluxel:prebuild] evaluateTopLevelCalls requires non-empty sources and importedName',
		)
	}
	const sourceSet = new Set(sources)
	const slices: SlicedModule[] = []

	for (let index = 0; index < modules.length; index++) {
		const mod = modules[index]!
		if (!mod.code.includes(importedName)) continue
		const sliced = sliceModuleTopLevelCalls(mod.code, mod.id, sourceSet, importedName)
		if (!sliced) continue
		slices.push({
			virtualId: `\0pluxel:prebuild-slice:${index}:${mod.id}`,
			originId: mod.id,
			code: sliced,
		})
	}

	if (slices.length === 0) return []

	const sliceByVirtualId = new Map(slices.map((item) => [item.virtualId, item]))
	const moduleCodeByPath = new Map(modules.map((item) => [resolve(item.id), item.code]))
	const allModulesById = graph?.allModulesById
	const hostResolve = graph?.hostResolve
	const entryId = '\0pluxel:prebuild-eval-entry'
	const frameworkResolver = createPrebuildFrameworkResolver()
	const sourceResolver = new ResolverFactory({
		conditionNames: ['@pluxel/hmr', '@pluxel/source', 'node', 'import', 'module', 'default'],
		mainFields: ['module', 'main'],
		extensions: ['.ts', '.tsx', '.mts', '.mjs', '.js', '.jsx', '.cjs', '.json'],
		extensionAlias: sourceExtensionAliases,
	})

	const build = await rolldown({
		cwd: root,
		input: entryId,
		platform: 'node',
		...(graph?.target
			? {
					transform: {
						define: createPluxelTargetOnlyDefine(graph.target),
					},
				}
			: {}),
		treeshake: {
			moduleSideEffects: false,
		},
		plugins: [
			i18nRolldownPlugin(root),
			{
				name: 'pluxel:prebuild-slice-loader',
				async resolveId(source, importer) {
					if (source === entryId) return entryId
					if (sliceByVirtualId.has(source)) return source
					if (allModulesById?.has(source)) return source
					if (source.startsWith('node:')) return { id: source, external: true }
					if (source.startsWith('cloudflare:')) return '\0pluxel:prebuild-empty-stub'

					const realImporter =
						importer && sliceByVirtualId.has(importer)
							? sliceByVirtualId.get(importer)!.originId
							: importer && !importer.startsWith('\0')
								? importer
								: resolve(root, 'package.json')
					const baseDir = dirname(realImporter)

					// Keep @pluxel/* framework packages external as file:// URLs in the active loader realm so
					// WeakMap registries (such as @pluxel/commands definitions) share one canonical instance.
					if (source.startsWith('@pluxel/')) {
						const hit = resolveFrameworkSpecifier(frameworkResolver, root, source, baseDir)
						if (hit) {
							return { id: pathToFileURL(hit).href, external: true }
						}
					}

					if (hostResolve) {
						const hostImporter =
							importer && sliceByVirtualId.has(importer) ? realImporter : importer
						const resolved = await hostResolve(source, hostImporter).catch((): null => null)
						if (resolved && !resolved.external) {
							if (allModulesById?.has(resolved.id)) return resolved.id
							const clean = resolved.id.split('?', 1)[0]!
							if (isAbsolute(clean)) {
								if (clean.endsWith('.node')) {
									return { id: pathToFileURL(clean).href, external: true }
								}
								return resolve(clean)
							}
						}
					}

					if (source.startsWith('.') || source.startsWith('#') || isAbsolute(source)) {
						const hit = sourceResolver.sync(baseDir, source).path
						if (hit) return hit
						return null
					}

					const hit =
						sourceResolver.sync(baseDir, source).path ?? sourceResolver.sync(root, source).path
					if (hit) {
						if (hit.endsWith('.node')) {
							return { id: pathToFileURL(hit).href, external: true }
						}
						return hit
					}
					return null
				},
				load(id) {
					if (id === entryId) {
						const imports = slices
							.map(
								(slice, i) =>
									`import { __pluxel_extracted as __s${i} } from ${JSON.stringify(slice.virtualId)};`,
							)
							.join('\n')
						const spreads = slices.map((_, i) => `...__s${i}`).join(', ')
						return `${imports}\nexport const __pluxel_all = [${spreads}];\n`
					}
					if (id === '\0pluxel:prebuild-empty-stub') {
						return 'export default {};\n'
					}
					const slice = sliceByVirtualId.get(id)
					if (slice) return slice.code
					const fromGraph = allModulesById?.get(id)
					if (fromGraph !== undefined) return fromGraph
					const clean = resolve(id.split('?', 1)[0]!)
					const existing = moduleCodeByPath.get(clean)
					if (existing !== undefined) return existing
					return null
				},
			},
		],
	})

	let stageDir: string | undefined
	try {
		const generated = await build.generate({
			format: 'esm',
			codeSplitting: false,
		})
		const chunk = generated.output.find((item) => item.type === 'chunk')
		if (!chunk || chunk.type !== 'chunk') return []

		stageDir = await mkdtemp(join(tmpdir(), 'pluxel-prebuild-'))
		const stageFile = join(stageDir, 'extract.mjs')
		await writeFile(stageFile, chunk.code, 'utf8')
		const evaluated = (await import(pathToFileURL(stageFile).href)) as {
			__pluxel_all?: readonly T[]
		}
		return Object.freeze([...(evaluated.__pluxel_all ?? [])])
	} finally {
		await build.close()
		if (stageDir) {
			await rm(stageDir, { recursive: true, force: true }).catch((): undefined => undefined)
		}
	}
}

function sliceModuleTopLevelCalls(
	code: string,
	id: string,
	sources: ReadonlySet<string>,
	importedName: string,
): string | undefined {
	const ast = parseStandaloneWithLang(code, id)
	if (!ast) return undefined

	const directLocalNames = new Set<string>()
	const namespaceLocalNames = new Set<string>()
	const importUnits: Array<{
		code: string
		localNames: Set<string>
	}> = []

	for (const stmt of ast.body) {
		if (stmt.type !== 'ImportDeclaration') continue
		if (stmt.importKind === 'type') continue
		const src = stmt.source.value
		const localNames = new Set<string>()
		for (const spec of stmt.specifiers) {
			if (spec.type === 'ImportSpecifier') {
				if ((spec as unknown as { importKind?: string }).importKind === 'type') continue
				localNames.add(spec.local.name)
				if (sources.has(src)) {
					const imported =
						spec.imported.type === 'Identifier'
							? spec.imported.name
							: String((spec.imported as { value?: unknown }).value ?? '')
					if (imported === importedName) directLocalNames.add(spec.local.name)
				}
			} else if (spec.type === 'ImportNamespaceSpecifier') {
				localNames.add(spec.local.name)
				if (sources.has(src)) namespaceLocalNames.add(spec.local.name)
			} else if (spec.type === 'ImportDefaultSpecifier') {
				localNames.add(spec.local.name)
			}
		}
		if (localNames.size > 0) {
			importUnits.push({
				code: code.slice(stmt.start, stmt.end),
				localNames,
			})
		}
	}

	if (directLocalNames.size === 0 && namespaceLocalNames.size === 0) return undefined

	const isTargetCall = (rawNode: unknown): boolean => {
		const node = unwrapExpr(rawNode as AstNode | undefined)
		if (!node || node.type !== 'CallExpression' || node.optional) return false
		const callee = unwrapExpr(node.callee as AstNode)
		if (!callee) return false
		if (callee.type === 'Identifier') {
			const name = readIdentifier(callee)
			return Boolean(name && directLocalNames.has(name))
		}
		if (callee.type === 'MemberExpression' && !callee.computed && !callee.optional) {
			const obj = readIdentifier(unwrapExpr(callee.object as AstNode))
			const prop = readIdentifier(callee.property as AstNode)
			return Boolean(obj && namespaceLocalNames.has(obj) && prop === importedName)
		}
		return false
	}

	const units: SliceUnit[] = []
	const targetNames: string[] = []
	let syntheticCounter = 0

	const pushVariableDeclaration = (varDecl: AstNode): void => {
		const kind = String(varDecl.kind ?? 'const')
		const declarations = (varDecl.declarations as AstNode[] | undefined) ?? []
		for (const decl of declarations) {
			const idNode = decl.id as AstNode
			const initNode = decl.init as AstNode | undefined
			const defines = new Set<string>()
			collectPatternIdentifiers(idNode, defines)
			const refs = new Set<string>()
			if (initNode) collectReferencedIdentifiers(initNode as unknown as EstreeNode, refs)
			for (const d of defines) refs.delete(d)
			const declSlice = code.slice(Number(decl.start), Number(decl.end))
			units.push({
				code: `${kind} ${declSlice};`,
				defines,
				refs,
			})
			if (initNode && isTargetCall(initNode)) {
				const directId = readIdentifier(idNode)
				if (directId) {
					targetNames.push(directId)
				} else {
					const temp = `__pluxel_target_${syntheticCounter++}`
					const exprCode = code.slice(Number(initNode.start), Number(initNode.end))
					const exprRefs = new Set<string>()
					collectReferencedIdentifiers(initNode as unknown as EstreeNode, exprRefs)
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

	for (const rawStmt of ast.body) {
		const stmt = rawStmt as unknown as AstNode
		if (stmt.type === 'ImportDeclaration') continue
		if (stmt.type === 'ExportNamedDeclaration') {
			const inner = stmt.declaration as AstNode | undefined
			if (!inner) continue
			if (inner.type === 'VariableDeclaration') {
				pushVariableDeclaration(inner)
				continue
			}
			if (inner.type === 'FunctionDeclaration' || inner.type === 'ClassDeclaration') {
				const name = readIdentifier(inner.id as AstNode | undefined)
				if (!name) continue
				const refs = new Set<string>()
				collectReferencedIdentifiers(inner as unknown as EstreeNode, refs)
				refs.delete(name)
				units.push({
					code: code.slice(Number(inner.start), Number(inner.end)),
					defines: new Set([name]),
					refs,
				})
			}
			continue
		}
		if (stmt.type === 'ExportDefaultDeclaration') {
			const decl = stmt.declaration as AstNode | undefined
			if (decl && isTargetCall(decl)) {
				const temp = `__pluxel_target_${syntheticCounter++}`
				const exprRefs = new Set<string>()
				collectReferencedIdentifiers(decl as unknown as EstreeNode, exprRefs)
				units.push({
					code: `const ${temp} = ${code.slice(Number(decl.start), Number(decl.end))};`,
					defines: new Set([temp]),
					refs: exprRefs,
				})
				targetNames.push(temp)
			}
			continue
		}
		if (stmt.type === 'VariableDeclaration') {
			pushVariableDeclaration(stmt)
			continue
		}
		if (stmt.type === 'FunctionDeclaration' || stmt.type === 'ClassDeclaration') {
			const name = readIdentifier(stmt.id as AstNode | undefined)
			if (!name) continue
			const refs = new Set<string>()
			collectReferencedIdentifiers(stmt as unknown as EstreeNode, refs)
			refs.delete(name)
			units.push({
				code: code.slice(Number(stmt.start), Number(stmt.end)),
				defines: new Set([name]),
				refs,
			})
			continue
		}
		if (stmt.type === 'ExpressionStatement') {
			const expr = stmt.expression as AstNode | undefined
			if (expr && isTargetCall(expr)) {
				const temp = `__pluxel_target_${syntheticCounter++}`
				const exprRefs = new Set<string>()
				collectReferencedIdentifiers(expr as unknown as EstreeNode, exprRefs)
				units.push({
					code: `const ${temp} = ${code.slice(Number(expr.start), Number(expr.end))};`,
					defines: new Set([temp]),
					refs: exprRefs,
				})
				targetNames.push(temp)
			}
		}
	}

	if (targetNames.length === 0) return undefined

	// Compute transitive local unit & import reachability from targetNames
	const providerBySymbol = new Map<string, number>()
	for (let i = 0; i < units.length; i++) {
		for (const def of units[i]!.defines) {
			if (!providerBySymbol.has(def)) providerBySymbol.set(def, i)
		}
	}

	const neededUnits = new Set<number>()
	const neededSymbols = new Set<string>(targetNames)
	const symbolQueue = [...targetNames]
	while (symbolQueue.length > 0) {
		const sym = symbolQueue.pop()!
		const unitIdx = providerBySymbol.get(sym)
		if (unitIdx === undefined || neededUnits.has(unitIdx)) continue
		neededUnits.add(unitIdx)
		for (const ref of units[unitIdx]!.refs) {
			if (!neededSymbols.has(ref)) {
				neededSymbols.add(ref)
				symbolQueue.push(ref)
			}
		}
	}

	const keptImports = importUnits
		.filter((imp) => {
			for (const local of imp.localNames) {
				if (neededSymbols.has(local)) return true
			}
			return false
		})
		.map((imp) => imp.code)

	const keptStatements = [...neededUnits].sort((a, b) => a - b).map((idx) => units[idx]!.code)

	return [
		...keptImports,
		...keptStatements,
		`export const __pluxel_extracted = [${targetNames.join(', ')}];`,
	].join('\n')
}

function unwrapExpr(node: AstNode | undefined): AstNode | undefined {
	let current = node
	while (
		current &&
		(current.type === 'ParenthesizedExpression' ||
			current.type === 'TSAsExpression' ||
			current.type === 'TSSatisfiesExpression' ||
			current.type === 'TSNonNullExpression' ||
			current.type === 'TSTypeAssertion')
	) {
		current = current.expression as AstNode | undefined
	}
	return current
}

function collectPatternIdentifiers(node: AstNode | undefined, out: Set<string>): void {
	if (!node) return
	switch (node.type) {
		case 'Identifier': {
			const name = readIdentifier(node)
			if (name) out.add(name)
			return
		}
		case 'AssignmentPattern':
			collectPatternIdentifiers(node.left as AstNode | undefined, out)
			return
		case 'RestElement':
			collectPatternIdentifiers(node.argument as AstNode | undefined, out)
			return
		case 'ArrayPattern':
			for (const el of (node.elements as (AstNode | null)[] | undefined) ?? []) {
				if (el) collectPatternIdentifiers(el, out)
			}
			return
		case 'ObjectPattern':
			for (const prop of (node.properties as AstNode[] | undefined) ?? []) {
				if (prop.type === 'RestElement') {
					collectPatternIdentifiers(prop.argument as AstNode | undefined, out)
				} else {
					collectPatternIdentifiers(prop.value as AstNode | undefined, out)
				}
			}
			return
	}
}

function collectReferencedIdentifiers(node: EstreeNode, out: Set<string>): void {
	switch (node.type) {
		case 'Identifier': {
			const name = readIdentifier(node)
			if (name) out.add(name)
			return
		}
		case 'Property':
			if (node.computed === true && isNodeLike(node.key)) {
				collectReferencedIdentifiers(node.key, out)
			}
			if (isNodeLike(node.value)) collectReferencedIdentifiers(node.value, out)
			return
		case 'MemberExpression':
			if (isNodeLike(node.object)) collectReferencedIdentifiers(node.object, out)
			if (node.computed === true && isNodeLike(node.property)) {
				collectReferencedIdentifiers(node.property, out)
			}
			return
		case 'MethodDefinition':
		case 'PropertyDefinition':
		case 'AccessorProperty':
			if (node.computed === true && isNodeLike(node.key)) {
				collectReferencedIdentifiers(node.key, out)
			}
			if (isNodeLike(node.value)) collectReferencedIdentifiers(node.value, out)
			return
		case 'LabeledStatement':
			if (isNodeLike(node.body)) collectReferencedIdentifiers(node.body, out)
			return
		case 'BreakStatement':
		case 'ContinueStatement':
			return
	}
	const keys = visitorKeys[node.type]
	if (!keys) return
	for (const key of keys) {
		const value = node[key]
		if (Array.isArray(value)) {
			for (const item of value) {
				if (isNodeLike(item)) collectReferencedIdentifiers(item, out)
			}
		} else if (isNodeLike(value)) {
			collectReferencedIdentifiers(value, out)
		}
	}
}
