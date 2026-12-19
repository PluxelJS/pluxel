import { randomUUID } from 'node:crypto'
import { readFile, realpath } from 'node:fs/promises'
import { dirname, isAbsolute, resolve, sep } from 'node:path'
import type { HostTarget, PluginDefinitionAddress } from '@pluxel/core'
import MagicString from 'magic-string'
import { visitorKeys } from 'oxc-parser'
import { ResolverFactory } from 'oxc-resolver'
import { readPackageName, sourceExtensionAliases } from '../artifacts/node-module-imports'
import { HOST_APP_SOURCES } from '../compiler/application-ast'
import {
	isNodeLike,
	parseStandaloneWithLang,
	readIdentifier,
	type AstNode,
	type EstreeNode,
} from '../compiler/ast'
import type { ViteCompatPlugin } from '../compiler/compat'
import { readModuleImports } from '../compiler/imports'
import { createSemanticsPlugin, semanticHint } from '../compiler/semantics'
import { hasExportCondition } from '../source-exports'
import { findNearestPackageJson, readRawManifest } from '../workspace/manifest'
import {
	evaluateTopLevelCalls,
	importModuleFromPrebuildRoot,
	type PrebuildHostResolve,
} from './evaluate'
import type {
	PluxelPrebuildContext,
	PluxelPrebuildContributor,
	PluxelPrebuildModule,
} from './types'
export { validatePrebuildContributors } from './validate'

const VIRTUAL_PREBUILD_ID = '\0pluxel:prebuild-payload'

type PrebuildHookContext = Pick<
	Partial<import('rolldown').PluginContext>,
	'getModuleIds' | 'getModuleInfo' | 'resolve' | 'addWatchFile'
>

export function createPrebuildPlugin(options: {
	getRoot(): string
	target?: HostTarget | ((ctx: PrebuildHookContext) => HostTarget | undefined)
	contributors: readonly PluxelPrebuildContributor[]
	getPlugins?(): readonly PluginDefinitionAddress[]
}): ViteCompatPlugin {
	let placeholder = makePlaceholder()
	let hasBoundApplication = false
	let payloadTask: Promise<string> | undefined
	const watchedFiles = new Set<string>()

	function makePlaceholder(): string {
		return `__PLUXEL_PREBUILD_${randomUUID().replaceAll('-', '_')}__`
	}

	async function runContributors(pluginCtx: PrebuildHookContext): Promise<string> {
		const root = resolve(options.getRoot())
		const resolvedTarget =
			typeof options.target === 'function' ? options.target(pluginCtx) : options.target
		const discoveredPlugins = options.getPlugins ? options.getPlugins() : []
		const { modules, allModulesById } = await collectGraphModules(
			root,
			pluginCtx,
			discoveredPlugins,
		)
		const hostResolve: PrebuildHostResolve | undefined = pluginCtx.resolve
			? async (source, importer) => {
					const hit = await pluginCtx.resolve!(source, importer, { skipSelf: true })
					if (!hit) return null
					return { id: hit.id, external: Boolean(hit.external) }
				}
			: undefined
		const prebuildCtx: PluxelPrebuildContext = {
			root,
			...(resolvedTarget ? { target: resolvedTarget } : {}),
			modules,
			plugins: discoveredPlugins,
			addWatchFile: (file) => {
				const target = resolve(file)
				watchedFiles.add(target)
				pluginCtx.addWatchFile?.(target)
			},
			importModule: (specifier) => importModuleFromPrebuildRoot(root, specifier),
			evaluateTopLevelCalls: (extractOptions) =>
				evaluateTopLevelCalls(root, modules, extractOptions, {
					...(resolvedTarget ? { target: resolvedTarget } : {}),
					allModulesById,
					...(hostResolve ? { hostResolve } : {}),
				}),
		}
		const rawRecord: Record<string, unknown> = Object.create(null)
		for (const contributor of options.contributors) {
			const produced = await contributor.build(prebuildCtx)
			if (produced === undefined) continue
			const validated = contributor.key.parse(produced)
			let serializedItem: string
			try {
				serializedItem = JSON.stringify(validated)
			} catch (cause) {
				throw new Error(
					`[pluxel:prebuild] Contributor "${contributor.name}" (${contributor.key.id}) returned a non-JSON-serializable value`,
					{ cause },
				)
			}
			// Round-trip verify JSON boundary so runtime deserialization matches build validation
			contributor.key.parse(JSON.parse(serializedItem))
			rawRecord[contributor.key.id] = JSON.parse(serializedItem)
		}
		return serializePrebuildJson(rawRecord)
	}

	return {
		name: 'pluxel:prebuild',
		buildStart() {
			placeholder = makePlaceholder()
			hasBoundApplication = false
			payloadTask = undefined
			watchedFiles.clear()
		},
		resolveId(id) {
			if (id === VIRTUAL_PREBUILD_ID) return VIRTUAL_PREBUILD_ID
			return null
		},
		load(id) {
			if (id === VIRTUAL_PREBUILD_ID) {
				return `export default globalThis.${placeholder};\n`
			}
			return null
		},
		transform: {
			order: 'post',
			filter: {
				id: {
					include: [/\.[cm]?[jt]sx?(?:\?.*)?$/],
					exclude: [/\.d\.[cm]?ts(?:\?.*)?$/],
				},
				code: /define(?:Host)?Application/,
			},
			handler(code, rawId) {
				if (rawId.startsWith('\0')) return null
				if (!code.includes('defineApplication') && !code.includes('defineHostApplication')) {
					return null
				}
				const id = rawId.split('?', 1)[0]!
				const ast = parseStandaloneWithLang(code, id)
				if (!ast) return null

				const directHelpers = new Set<string>()
				const namespaceHelpers = new Set<string>()
				for (const stmt of ast.body) {
					if (stmt.type !== 'ImportDeclaration' || stmt.importKind === 'type') continue
					if (!HOST_APP_SOURCES.has(stmt.source.value)) continue
					for (const spec of stmt.specifiers) {
						if (spec.type === 'ImportSpecifier') {
							if ((spec as unknown as { importKind?: string }).importKind === 'type') continue
							const imported =
								spec.imported.type === 'Identifier'
									? spec.imported.name
									: String((spec.imported as { value?: unknown }).value ?? '')
							if (imported === 'defineApplication' || imported === 'defineHostApplication') {
								directHelpers.add(spec.local.name)
							}
						} else if (spec.type === 'ImportNamespaceSpecifier') {
							namespaceHelpers.add(spec.local.name)
						}
					}
				}
				if (directHelpers.size === 0 && namespaceHelpers.size === 0) return null

				const calls = findUnshadowedApplicationCalls(
					ast.body as unknown as EstreeNode[],
					directHelpers,
					namespaceHelpers,
				)
				if (calls.length === 0) return null

				const output = new MagicString(code)
				hasBoundApplication = true
				output.prepend(
					`import { __bindApplicationPrebuild as __pluxelBindPrebuild } from '@pluxel/core/toolchain';\nimport __pluxelPrebuildPayload from ${JSON.stringify(VIRTUAL_PREBUILD_ID)};\n`,
				)
				for (const call of calls) {
					output.appendLeft(call.start, '__pluxelBindPrebuild(')
					output.appendRight(call.end, ', __pluxelPrebuildPayload)')
				}
				return {
					code: output.toString(),
					map: output.generateMap({ hires: true }),
				}
			},
		},
		async buildEnd(error) {
			if (error || !hasBoundApplication) return
			payloadTask = runContributors(this)
			await payloadTask
		},
		async renderChunk(code) {
			if (!code.includes(placeholder)) return null
			payloadTask ??= runContributors(this)
			const serialized = await payloadTask

			const output = new MagicString(code)
			const pattern = new RegExp(`(?:globalThis\\.)?\\b${placeholder}\\b`, 'g')
			let match: RegExpExecArray | null
			let replaced = false
			while ((match = pattern.exec(code)) !== null) {
				output.overwrite(match.index, match.index + match[0].length, `(${serialized})`)
				replaced = true
			}
			if (!replaced) return null
			return {
				code: output.toString(),
				map: output.generateMap({ hires: true }),
			}
		},
		generateBundle(_, bundle) {
			for (const item of Object.values(bundle)) {
				if (item.type === 'chunk' && item.code.includes(placeholder)) {
					this.error(
						`[pluxel:prebuild] Unresolved prebuild placeholder remained in chunk ${item.fileName}`,
					)
				}
			}
		},
	}
}

/** Escape `<`, U+2028, and U+2029 so embedded JSON literals are safe inside HTML `<script>` modules. */
function serializePrebuildJson(value: Record<string, unknown>): string {
	return JSON.stringify(value)
		.replaceAll('<', '\\u003c')
		.replaceAll('\u2028', '\\u2028')
		.replaceAll('\u2029', '\\u2029')
}

const MAX_EXTERNAL_PACKAGE_MODULES = 64
const SOURCE_MODULE_EXT = /\.(?:[cm]?[jt]s|[jt]sx)$/
const SKIPPED_FRAMEWORK_PACKAGES = new Set([
	'@pluxel/core',
	'@pluxel/context',
	'@pluxel/host',
	'@pluxel/host-vite',
	'@pluxel/rolldown',
	'@pluxel/cli',
	'@pluxel/agent-sdk',
	'@pluxel/test',
])

async function collectGraphModules(
	root: string,
	pluginCtx: PrebuildHookContext,
	discoveredPlugins: readonly PluginDefinitionAddress[],
): Promise<{
	readonly modules: readonly PluxelPrebuildModule[]
	readonly allModulesById: ReadonlyMap<string, string>
}> {
	const collected = new Map<string, PluxelPrebuildModule>()
	const allModulesById = new Map<string, string>()
	const externalSeeds = new Set<string>()

	for (const rawId of pluginCtx.getModuleIds?.() ?? []) {
		const info = pluginCtx.getModuleInfo?.(rawId)
		if (!info || typeof info.code !== 'string') continue
		allModulesById.set(rawId, info.code)
		if (rawId.startsWith('\0')) continue
		const clean = rawId.split('?', 1)[0]!
		if (!isAbsolute(clean)) continue
		const resolved = resolve(clean)
		if (!allModulesById.has(resolved)) {
			allModulesById.set(resolved, info.code)
		}
		if (!collected.has(resolved)) {
			collected.set(resolved, { id: resolved, code: info.code })
		}
		const parsedImports = readModuleImports(info.code, resolved)
		if (parsedImports) {
			for (const imp of parsedImports.imports) {
				if (imp.typeOnly || imp.specifier.includes(':')) continue
				const pkgName = readPackageName(imp.specifier)
				if (pkgName && !SKIPPED_FRAMEWORK_PACKAGES.has(pkgName)) {
					externalSeeds.add(imp.specifier)
				}
			}
		}
	}

	// In `modules` delivery (or externalized library builds), assembled plugin packages stay external.
	// Resolve their declared entries and walk package-internal relative modules so prebuild contributors
	// discover sub-modules such as `./src/commands.ts` identically to bundled builds.
	for (const address of discoveredPlugins) {
		if (address.entry.kind === 'package-root') {
			externalSeeds.add(address.entry.packageName)
		} else if (address.entry.kind === 'package-subpath') {
			const sub = address.entry.subpath.replace(/^\.?\//, '')
			externalSeeds.add(sub ? `${address.entry.packageName}/${sub}` : address.entry.packageName)
		}
	}
	if (externalSeeds.size > 0) {
		const builtResolver = new ResolverFactory({
			conditionNames: ['node', 'import', 'module', 'default'],
			mainFields: ['module', 'main'],
			extensions: ['.mjs', '.js', '.mts', '.ts', '.tsx', '.jsx'],
			extensionAlias: sourceExtensionAliases,
		})
		const sourceResolver = new ResolverFactory({
			conditionNames: ['@pluxel/hmr', '@pluxel/source', 'node', 'import', 'module', 'default'],
			mainFields: ['module', 'main'],
			extensions: ['.ts', '.tsx', '.mts', '.mjs', '.js', '.jsx'],
			extensionAlias: sourceExtensionAliases,
		})
		const packageEligibility = new Map<string, boolean>()
		const semanticsByPkg = new Map<string, Promise<(code: string, id: string) => Promise<string>>>()

		const getLowerer = (
			pkgRoot: string,
			pkgJsonPath: string,
		): Promise<(code: string, id: string) => Promise<string>> => {
			let existing = semanticsByPkg.get(pkgRoot)
			if (!existing) {
				existing = (async () => {
					const semantics = createSemanticsPlugin({
						root: pkgRoot,
						packageJsonPath: pkgJsonPath,
					})
					const plugin = semantics.plugin
					const fakeCtx = {
						addWatchFile: (file: string) => pluginCtx.addWatchFile?.(file),
						error: (msg: string): never => {
							throw new Error(msg)
						},
						resolve: async (source: string, importer?: string) => {
							const base = importer ? dirname(importer) : pkgRoot
							const hit =
								sourceResolver.sync(base, source).path ?? builtResolver.sync(base, source).path
							return hit ? { id: await realpath(hit).catch(() => resolve(hit)) } : null
						},
					}
					const buildStart = plugin.buildStart
					if (typeof buildStart === 'function') {
						await buildStart.call(fakeCtx as never, {} as never)
					} else if (buildStart && typeof buildStart === 'object' && 'handler' in buildStart) {
						await buildStart.handler.call(fakeCtx as never, {} as never)
					}
					const transformHook = plugin.transform
					const transformFn =
						typeof transformHook === 'function'
							? transformHook
							: transformHook && typeof transformHook === 'object' && 'handler' in transformHook
								? transformHook.handler
								: undefined
					return async (code: string, id: string): Promise<string> => {
						if (!transformFn) return code
						const res = await transformFn.call(fakeCtx as never, code, id, {} as never)
						if (typeof res === 'string') return res
						if (res && typeof res === 'object' && typeof res.code === 'string') return res.code
						return code
					}
				})()
				semanticsByPkg.set(pkgRoot, existing)
			}
			return existing
		}

		for (const spec of externalSeeds) {
			const hit = builtResolver.sync(root, spec).path ?? sourceResolver.sync(root, spec).path
			if (!hit || !SOURCE_MODULE_EXT.test(hit)) continue
			const entryFile = await realpath(hit).catch(() => resolve(hit))
			if (collected.has(entryFile)) continue

			const pkgJsonRaw = await findNearestPackageJson(dirname(entryFile))
			if (!pkgJsonRaw) continue
			const pkgJsonPath = await realpath(pkgJsonRaw).catch(() => resolve(pkgJsonRaw))
			const pkgRoot = dirname(pkgJsonPath)
			let eligible = packageEligibility.get(pkgRoot)
			if (eligible === undefined) {
				try {
					const manifest = readRawManifest(pkgJsonPath).data
					eligible =
						manifest.pluxel !== undefined || hasExportCondition(manifest.exports, '@pluxel/hmr')
				} catch {
					eligible = false
				}
				packageEligibility.set(pkgRoot, eligible)
			}
			if (!eligible) continue

			const isUncompiledSource = /\.[cm]?tsx?$/.test(entryFile)
			const activeResolver = isUncompiledSource ? sourceResolver : builtResolver
			const queue: string[] = [entryFile]
			const visitedInPkg = new Set<string>()
			while (queue.length > 0 && visitedInPkg.size < MAX_EXTERNAL_PACKAGE_MODULES) {
				const current = queue.shift()!
				if (visitedInPkg.has(current)) continue
				visitedInPkg.add(current)
				if (collected.has(current)) continue

				const rawDisk = await readFile(current, 'utf8').catch((): undefined => undefined)
				if (rawDisk === undefined) continue
				pluginCtx.addWatchFile?.(current)

				let disk = rawDisk
				if (
					/\.[cm]?tsx?$/.test(current) &&
					!/(?:^|[\\/])node_modules[\\/]/.test(current) &&
					semanticHint(rawDisk) &&
					!rawDisk.includes('// [pluxel-plugin-semantics] Injected facts')
				) {
					const lower = await getLowerer(pkgRoot, pkgJsonPath)
					disk = await lower(rawDisk, current)
				}

				collected.set(current, { id: current, code: disk })
				allModulesById.set(current, disk)

				const localImports = readModuleImports(rawDisk, current)
				if (!localImports) continue
				const currentDir = dirname(current)
				for (const imp of localImports.imports) {
					if (imp.typeOnly) continue
					const s = imp.specifier
					if (!s.startsWith('.') && (!s.startsWith('#') || s.startsWith('#i18n'))) continue
					const childHit =
						activeResolver.sync(currentDir, s).path ?? sourceResolver.sync(currentDir, s).path
					if (!childHit || !SOURCE_MODULE_EXT.test(childHit)) continue
					const childResolved = await realpath(childHit).catch(() => resolve(childHit))
					if (
						(childResolved === pkgRoot || childResolved.startsWith(pkgRoot + sep)) &&
						!visitedInPkg.has(childResolved) &&
						!collected.has(childResolved)
					) {
						queue.push(childResolved)
					}
				}
			}
		}
	}

	return {
		modules: Object.freeze([...collected.values()]),
		allModulesById,
	}
}

function findUnshadowedApplicationCalls(
	statements: readonly EstreeNode[],
	directHelpers: ReadonlySet<string>,
	namespaceHelpers: ReadonlySet<string>,
): Array<{ start: number; end: number }> {
	const matches: Array<{ start: number; end: number }> = []
	const topShadowed = new Set<string>()
	for (const stmt of statements) {
		collectScopeDeclarations(stmt, topShadowed, true)
	}

	const walk = (node: EstreeNode, shadowed: ReadonlySet<string>): void => {
		if (
			node.type === 'FunctionDeclaration' ||
			node.type === 'FunctionExpression' ||
			node.type === 'ArrowFunctionExpression'
		) {
			const nextShadowed = new Set(shadowed)
			const fn = node as unknown as AstNode
			const fnId = readIdentifier(fn.id as AstNode | undefined)
			if (fnId) nextShadowed.add(fnId)
			for (const param of (fn.params as AstNode[] | undefined) ?? []) {
				collectBindingNames(param, nextShadowed)
			}
			const body = fn.body as EstreeNode | undefined
			if (body) {
				if (body.type === 'BlockStatement') {
					for (const child of ((body as unknown as AstNode).body as EstreeNode[] | undefined) ??
						[]) {
						collectScopeDeclarations(child, nextShadowed, false)
					}
				}
				walk(body, nextShadowed)
			}
			return
		}
		if (node.type === 'BlockStatement') {
			const nextShadowed = new Set(shadowed)
			for (const child of ((node as unknown as AstNode).body as EstreeNode[] | undefined) ?? []) {
				collectScopeDeclarations(child, nextShadowed, false)
			}
			for (const child of ((node as unknown as AstNode).body as EstreeNode[] | undefined) ?? []) {
				walk(child, nextShadowed)
			}
			return
		}

		if (node.type === 'CallExpression' && !(node as unknown as AstNode).optional) {
			const call = node as unknown as AstNode
			const callee = call.callee as AstNode
			let matched = false
			if (callee.type === 'Identifier') {
				const name = readIdentifier(callee)
				if (name && directHelpers.has(name) && !shadowed.has(name)) {
					matched = true
				}
			} else if (callee.type === 'MemberExpression' && !callee.computed && !callee.optional) {
				const obj = readIdentifier(callee.object as AstNode)
				const prop = readIdentifier(callee.property as AstNode)
				if (
					obj &&
					namespaceHelpers.has(obj) &&
					!shadowed.has(obj) &&
					(prop === 'defineApplication' || prop === 'defineHostApplication')
				) {
					matched = true
				}
			}
			if (matched && typeof call.start === 'number' && typeof call.end === 'number') {
				matches.push({ start: call.start, end: call.end })
			}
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

	for (const stmt of statements) {
		if (stmt.type === 'ImportDeclaration') continue
		walk(stmt, topShadowed)
	}
	return matches
}

function collectScopeDeclarations(stmt: EstreeNode, out: Set<string>, isModuleTop: boolean): void {
	if (stmt.type === 'ImportDeclaration') return
	const node = stmt as unknown as AstNode
	if (node.type === 'VariableDeclaration') {
		for (const decl of (node.declarations as AstNode[] | undefined) ?? []) {
			collectBindingNames(decl.id as AstNode | undefined, out)
		}
		return
	}
	if (node.type === 'FunctionDeclaration' || node.type === 'ClassDeclaration') {
		const name = readIdentifier(node.id as AstNode | undefined)
		if (name) out.add(name)
		return
	}
	if (isModuleTop && node.type === 'ExportNamedDeclaration' && node.declaration) {
		collectScopeDeclarations(node.declaration as unknown as EstreeNode, out, false)
	}
}

function collectBindingNames(pattern: AstNode | undefined, out: Set<string>): void {
	if (!pattern) return
	switch (pattern.type) {
		case 'Identifier': {
			const name = readIdentifier(pattern)
			if (name) out.add(name)
			return
		}
		case 'AssignmentPattern':
			collectBindingNames(pattern.left as AstNode | undefined, out)
			return
		case 'RestElement':
			collectBindingNames(pattern.argument as AstNode | undefined, out)
			return
		case 'ArrayPattern':
			for (const el of (pattern.elements as (AstNode | null)[] | undefined) ?? []) {
				if (el) collectBindingNames(el, out)
			}
			return
		case 'ObjectPattern':
			for (const prop of (pattern.properties as AstNode[] | undefined) ?? []) {
				if (prop.type === 'RestElement') {
					collectBindingNames(prop.argument as AstNode | undefined, out)
				} else {
					collectBindingNames(prop.value as AstNode | undefined, out)
				}
			}
			return
	}
}
