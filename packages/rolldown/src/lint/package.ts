import { existsSync, statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join, relative, resolve } from 'node:path'
import { visitorKeys } from 'oxc-parser'
import { assertPluginControlExports, controlEntry } from '../cli/control-exports'
import {
	assertManifestIssues,
	resolveWritableManifest,
	writeManifestIssues,
	type ManifestIssue,
} from '../cli/manifest-issues'
import { pluginDependencyIssues, pluginPublicationDependencyIssues } from '../cli/rules/plugin-deps'
import { collectPluginTargetIssues } from '../cli/rules/plugin-targets'
import { writeCheckedFile } from '../cli/write-checked-file'
import type { BuildLogger } from '../cli/types'
import {
	parseSource,
	readIdentifier,
	readStaticString,
	walkAst,
	type EstreeNode,
} from '../compiler/ast'
import { analyzeConfigDeclarations, mayUseConfigs } from '../compiler/config-declarations'
import {
	assertConfigDeclarationContracts,
	createConfigSchemaSourceResolver,
	extractConfigDeclarationFacts,
} from '../compiler/config-schema'
import { indexModule } from '../compiler/plugin-ast'
import { inspectPluginPackage, originKey, type InspectedPluginPackage } from '../compiler/semantics'
import {
	isPluxelParaglideImport,
	paraglideImportIssue,
	readParaglideManifestIssues,
} from '../i18n/manifest'
import { hasExportCondition, readSourceExportEntries } from '../source-exports'
import {
	analyzePluginTargets,
	createTargetAnalysisSession,
	type TargetAnalysisSession,
	type Witness,
} from '../targets/analysis'
import { loadWorkspaceInfo } from '../workspace/info'
import { readRawManifest } from '../workspace/manifest'
import type { WorkspacePackageJson } from '../workspace/package-json'
import {
	analyzeWorkbenchDefinitionIcons,
	mayDefineWorkbench,
	offsetToLineColumn,
	WorkbenchIconLoweringError,
} from '../workbench/icon-lowering'
import { formatLintDiagnostic, lintSource, sourceLocation } from './checker'
import { applyTextEditGroups, fixSource } from './fixer'
import { resolveLintGroups } from './manifest'
import { type PluxelLintGroups } from './lint-groups'
import { analyzePartGraph, checkCrossFilePartSpec } from './rules/plugin-spec-sync'
import type { TextEdit } from './shared/rule'
import { mayTriggerSourceLint } from './rule-set'
import { listLintSources } from './sources'

function collectI18nImports(ast: NonNullable<ReturnType<typeof parseSource>['program']>) {
	const specifiers = new Set<string>()
	walkAst(ast, (node) => {
		let source: unknown
		switch (node.type) {
			case 'ImportDeclaration':
			case 'ExportNamedDeclaration':
			case 'ExportAllDeclaration':
			case 'ImportExpression':
			case 'TSImportType':
				source = node.source
				break
			case 'TSExternalModuleReference':
				source = node.expression
				break
			case 'CallExpression':
				if (readIdentifier(node.callee) !== 'require' || !Array.isArray(node.arguments)) return
				source = node.arguments[0]
				break
			default:
				return
		}
		const specifier = readStaticString(source)
		if (specifier && isPluxelParaglideImport(specifier)) specifiers.add(specifier)
	})
	return specifiers
}

type SourceCheckOptions = {
	root: string
	sources: readonly string[]
	fix: boolean
	lint: PluxelLintGroups
	log: BuildLogger
	inspectPluginFacts?: boolean
}

async function checkSources({
	root,
	sources,
	fix,
	lint,
	log,
	inspectPluginFacts,
}: SourceCheckOptions) {
	const diagnostics: string[] = []
	const verifiedSources = new Map<string, string>()
	const configDeclarations: ReturnType<typeof extractConfigDeclarationFacts>[] = []
	const invalidImports: ManifestIssue[] = []
	let usesI18n = false

	for (const file of sources) {
		const original = await readFile(file, 'utf8')
		const fixed = fix ? fixSource(original, file, lint) : undefined
		const code = fixed?.code ?? original
		const parsed = fixed?.parsed ?? parseSource(code, file)
		if (parsed.error) {
			const { line, column } = sourceLocation(code, parsed.error.start)
			const reason = fixed?.changed ? 'Invalid lint fix, file unchanged. ' : ''
			diagnostics.push(`${file}:${line}:${column + 1} ${reason}${parsed.error.message}`)
			continue
		}
		const issues =
			fixed?.diagnostics ??
			(mayTriggerSourceLint(code, lint) ? lintSource(parsed.program, code, file, lint) : [])
		if (fixed && !fixed.converged) {
			const messages = issues.map((issue) => formatLintDiagnostic(issue, code, file))
			throw new Error(
				`Source lint fixes did not converge for ${file}, file unchanged.\n${messages.join('\n')}`,
			)
		}
		if (fixed?.changed) {
			await writeCheckedFile(file, original, code)
			log(`Fixed ${relative(root, file)}`)
		}
		if (issues.length > 0) {
			for (const issue of issues) diagnostics.push(formatLintDiagnostic(issue, code, file))
			continue
		}
		verifiedSources.set(resolve(file), code)
		if (mayDefineWorkbench(code)) {
			try {
				await analyzeWorkbenchDefinitionIcons({
					id: resolve(file),
					code,
					ast: parsed.program,
				})
			} catch (error) {
				if (error instanceof WorkbenchIconLoweringError) {
					const diagFile = error.diagnostic.file
					const diagCode =
						diagFile === resolve(file) ? code : await readFile(diagFile, 'utf8').catch(() => code)
					const { line, column } = offsetToLineColumn(diagCode, error.diagnostic.offset)
					diagnostics.push(`${diagFile}:${line}:${column} ${error.diagnostic.message}`)
					continue
				}
				throw error
			}
		}
		if (!inspectPluginFacts) continue
		if (code.includes('#i18n') || code.includes('\\')) {
			for (const specifier of collectI18nImports(parsed.program)) {
				usesI18n = true
				const issue = paraglideImportIssue(specifier)
				if (issue) invalidImports.push({ message: `${relative(root, file)}: ${issue}` })
			}
		}

		if (mayUseConfigs(code)) {
			configDeclarations.push(
				extractConfigDeclarationFacts(parsed.program, code, file, (message) => {
					throw new TypeError(message)
				}),
			)
		}
	}

	if (diagnostics.length > 0) throw new Error(diagnostics.join('\n'))
	return {
		verifiedSources,
		configDeclarations,
		invalidImports,
		usesI18n,
	}
}

async function verifyCrossFilePartSpecs(options: {
	sources: Awaited<ReturnType<typeof checkSources>>
	root: string
	semantic: InspectedPluginPackage
	fix: boolean
	log: BuildLogger
}): Promise<boolean> {
	const { root, semantic, fix, log } = options
	const fileCodes = new Map(semantic.files.map(({ id, code }) => [id, code]))
	const { verifiedSources, configDeclarations } = options.sources
	const declarations = new Map(configDeclarations.map((entry) => [entry.module.id, entry]))
	const directConfig = new Set<string>()
	// A semantic import may lead outside the package's enumerated lint sources.
	for (const id of new Set(semantic.owners.map((owner) => owner.moduleId))) {
		const code = fileCodes.get(id)
		if (!code || !mayUseConfigs(code)) continue
		const known = declarations.get(id)
		if (known?.module.code === code) {
			for (const declaration of known.declarations)
				directConfig.add(originKey(id, declaration.className))
		} else {
			const { program, error } = parseSource(code, id)
			if (error) throw new Error(`${id}: ${error.message}`)
			for (const field of analyzeConfigDeclarations(program as unknown as EstreeNode, visitorKeys)
				.fields)
				directConfig.add(originKey(id, field.className))
		}
	}
	if (directConfig.size === 0) return false
	const { reachable, configured } = analyzePartGraph(
		new Map(
			semantic.owners.map((owner) => [
				owner.key,
				owner.parts.flatMap(({ target }) =>
					target ? [originKey(target.moduleId, target.className)] : [],
				),
			]),
		),
		semantic.definitions
			.filter((d) => d.kind === 'plugin')
			.map((d) => originKey(d.moduleId, d.className)),
		directConfig,
	)

	const editsByFile = new Map<string, TextEdit[]>()
	const diagnostics: string[] = []
	for (const owner of semantic.owners) {
		if (!reachable.has(owner.key) || owner.parts.length === 0) continue
		const configuredParts = owner.parts.filter((part) => {
			if (!part.target) return false
			return configured.has(originKey(part.target.moduleId, part.target.className))
		})
		if (configuredParts.length === 0) continue
		const code = fileCodes.get(owner.moduleId)
		if (!code) continue
		const { program } = parseSource(code, owner.moduleId)
		if (!program) continue
		const classNode = indexModule(program as unknown as EstreeNode).classesByName.get(
			owner.className,
		)
		if (!classNode) continue
		const issue = checkCrossFilePartSpec({
			code,
			classNode,
			className: owner.className,
			requiredPartFields: configuredParts.map(({ fieldName }) => fieldName),
		})
		if (!issue) continue
		if (fix && issue.edit && verifiedSources.get(owner.moduleId) === code) {
			const list = editsByFile.get(owner.moduleId) ?? []
			list.push(issue.edit)
			editsByFile.set(owner.moduleId, list)
		} else {
			diagnostics.push(
				formatLintDiagnostic(
					{
						rule: 'plugin-spec-sync',
						message: issue.message,
						start: issue.start,
						end: issue.end,
					},
					code,
					owner.moduleId,
				),
			)
		}
	}

	if (editsByFile.size > 0) {
		for (const [file, edits] of editsByFile) {
			const original = fileCodes.get(file)!
			const { code: next, applied } = applyTextEditGroups(
				original,
				edits.map((edit) => [edit]),
			)
			if (applied !== edits.length || next === original)
				throw new Error(`${file}: conflicting or ineffective $spec edits, file unchanged.`)
			const { error } = parseSource(next, file)
			if (error) throw new Error(`${file}: invalid $spec fix, file unchanged. ${error.message}`)
			await writeCheckedFile(file, original, next)
			log(`Fixed ${relative(root, file)}`)
		}
		return true
	}
	if (diagnostics.length > 0) throw new Error(diagnostics.join('\n'))
	return false
}

const hostApplicationDependencies = ['@pluxel/host', '@pluxel/host-vite']

function isApplicationPackage(pkg: WorkspacePackageJson): boolean {
	if (hasExportCondition(pkg.exports, '@pluxel/source')) return false
	if (
		hostApplicationDependencies.some(
			(name) =>
				Object.hasOwn(pkg.dependencies ?? {}, name) ||
				Object.hasOwn(pkg.devDependencies ?? {}, name),
		)
	) {
		return true
	}
	return (
		pkg.exports === undefined &&
		(Object.hasOwn(pkg.dependencies ?? {}, '@pluxel/core') ||
			Object.hasOwn(pkg.devDependencies ?? {}, '@pluxel/core'))
	)
}

function lintOutputDirectories(
	root: string,
	manifest: WorkspacePackageJson,
	outDir?: string,
): Set<string> {
	const directories = new Set<string>()
	if (outDir) directories.add(resolve(root, outDir))
	const artifactRoot = (manifest.pluxel as { artifactRoot?: unknown } | undefined)?.artifactRoot
	if (typeof artifactRoot === 'string') directories.add(resolve(root, artifactRoot))
	return directories
}

export type WorkspaceLintScope = 'all' | 'plugins' | 'applications'

const WORKSPACE_LINT_CONCURRENCY = 6

export async function lintWorkspace(
	root: string,
	fix: boolean,
	log: BuildLogger,
	options: { scope?: WorkspaceLintScope } = {},
): Promise<number> {
	const scope = options.scope ?? 'all'
	const workspace = await loadWorkspaceInfo(root)
	const targetSession = fix ? undefined : createTargetAnalysisSession()
	const dirs = [...new Set([workspace.root, ...workspace.packageDirs])].sort()

	const checkDir = async (dir: string, dirLog: BuildLogger): Promise<boolean> => {
		const packageJsonPath = resolve(dir, 'package.json')
		const pkg = dir === workspace.root ? workspace.manifest : readRawManifest(packageJsonPath).data
		const applicationHost = Object.hasOwn(pkg.dependencies ?? {}, '@pluxel/host')
		const plugin = !applicationHost && hasExportCondition(pkg.exports, '@pluxel/hmr')
		if (plugin) {
			if (scope === 'applications') return false
		} else {
			if (scope === 'plugins' || !isApplicationPackage(pkg)) return false
		}
		dirLog(`[lint] Checking ${pkg.name ?? dir}`)
		if (plugin) {
			await lintPluginPackage({ root: dir, fix, log: dirLog, targetSession })
		} else {
			const lint = resolveLintGroups({ packageJsonPath, manifest: pkg })
			const sources = listLintSources(dir, lintOutputDirectories(dir, pkg))
			if (fix) await resolveWritableManifest(packageJsonPath)
			await checkSources({ root: dir, sources, fix, log: dirLog, lint })
		}
		return true
	}

	const failures: string[] = []
	let checked = 0
	if (fix) {
		for (const dir of dirs) {
			try {
				if (await checkDir(dir, log)) checked++
			} catch (cause) {
				failures.push(`${dir}: ${cause instanceof Error ? cause.message : String(cause)}`)
			}
		}
	} else {
		type DirResult = { checked: boolean; logs: unknown[][]; failure?: string }
		const results = Array.from<DirResult>({ length: dirs.length })
		let cursor = 0
		const worker = async () => {
			for (;;) {
				const index = cursor++
				if (index >= dirs.length) return
				const dir = dirs[index]!
				const logs: unknown[][] = []
				try {
					const didCheck = await checkDir(dir, (...args) => logs.push(args))
					results[index] = { checked: didCheck, logs }
				} catch (cause) {
					results[index] = {
						checked: false,
						logs,
						failure: `${dir}: ${cause instanceof Error ? cause.message : String(cause)}`,
					}
				}
			}
		}
		await Promise.all(
			Array.from({ length: Math.min(WORKSPACE_LINT_CONCURRENCY, dirs.length) }, worker),
		)
		for (const result of results) {
			for (const args of result.logs) log(...args)
			if (result.checked) checked++
			if (result.failure) failures.push(result.failure)
		}
	}
	if (failures.length > 0) throw new Error(failures.join('\n\n'))
	return checked
}

export type CheckedPluginPackage = Readonly<{
	manifest: WorkspacePackageJson
	lint: PluxelLintGroups
	sourceWitnesses: readonly Witness[]
	companionEntries?: ReadonlySet<string>
	/** Physical source files verified by `lintSource` during preflight; reused when unchanged. */
	verifiedSources: ReadonlyMap<string, string>
}>

export class PluginPackageTargetError extends Error {
	override readonly name = 'PluginPackageTargetError'
	readonly code = 'plugin_package_target'
	constructor(
		readonly manifest: WorkspacePackageJson,
		cause: unknown,
	) {
		super(cause instanceof Error ? cause.message : String(cause), { cause })
	}
}

/** Read-only preflight shared by CLI lint and the package preset; only explicit fix writes. */
export async function lintPluginPackage({
	root,
	fix = false,
	log,
	outDir,
	lint: explicitLint,
	targetSession,
}: {
	root: string
	fix?: boolean
	log: BuildLogger
	outDir?: string
	lint?: PluxelLintGroups
	targetSession?: TargetAnalysisSession
}): Promise<CheckedPluginPackage> {
	root = resolve(root)
	const packageJsonPath = resolve(root, 'package.json')
	const { data: pkg, raw } = readRawManifest(packageJsonPath)
	if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg))
		throw new Error(`${packageJsonPath}: expected a package manifest object`)
	const lint = resolveLintGroups({ lint: explicitLint, manifest: pkg, packageJsonPath })
	const entries = readSourceExportEntries(pkg.exports, root, (message) => {
		throw new Error(`${packageJsonPath}: ${message}`)
	})
	if (entries.size === 0)
		throw new Error(`${packageJsonPath}: expected public Plugin source exports`)
	if (fix) await resolveWritableManifest(packageJsonPath)

	const declaredArtifactRoot = (pkg.pluxel as { artifactRoot?: unknown } | undefined)?.artifactRoot
	const output =
		outDir !== undefined
			? resolve(root, outDir)
			: typeof declaredArtifactRoot === 'string' && declaredArtifactRoot.trim()
				? resolve(root, declaredArtifactRoot)
				: resolve(root, 'dist')
	const outputDirectories = lintOutputDirectories(root, pkg, output)
	const artifactPath = output && relative(root, output).replaceAll('\\', '/')
	assertPluginControlExports(
		pkg,
		artifactPath === undefined
			? undefined
			: controlEntry(artifactPath ? `./${artifactPath}/control` : './control'),
	)

	const sources = listLintSources(root, outputDirectories)
	if (sources.length === 0) throw new Error(`${packageJsonPath}: no Plugin source files to lint`)
	const inspect = async (repair: boolean) => {
		const checked = await checkSources({
			root,
			sources,
			fix: repair,
			log,
			lint,
			inspectPluginFacts: true,
		})
		const resolver = createConfigSchemaSourceResolver({
			async resolve(source, importer) {
				if (!importer) return null
				let id: string | undefined
				if (source.startsWith('.')) {
					const base = resolve(dirname(importer), source)
					const stem = base.replace(/\.[cm]?js$/, '')
					id = [
						base,
						...['.ts', '.mts', '.tsx', '.js', '.mjs'].map((ext) => stem + ext),
						join(base, 'index.ts'),
					].find((path) => existsSync(path) && statSync(path).isFile())
				} else {
					try {
						id = createRequire(importer).resolve(source)
					} catch {
						return null
					}
				}
				return id ? { id, external: false, moduleSideEffects: null, meta: {} } : null
			},
		})
		for (const { module, declarations } of checked.configDeclarations)
			await assertConfigDeclarationContracts(module, declarations, resolver)
		const semantic = await inspectPluginPackage({ packageJsonPath, cacheAst: true })
		if (!semantic.definitions.some(({ kind }) => kind === 'plugin'))
			throw new Error(`${packageJsonPath}: public entries do not export a marked Plugin`)
		return { checked, semantic }
	}
	let { checked, semantic } = await inspect(fix)
	if (await verifyCrossFilePartSpecs({ root, semantic, fix, log, sources: checked })) {
		// All missing fields are known in one pass. A second read-only pass must succeed.
		;({ checked, semantic } = await inspect(false))
		await verifyCrossFilePartSpecs({ root, semantic, fix: false, log, sources: checked })
	}
	const { invalidImports, usesI18n, verifiedSources } = checked

	// Diagnose a misplaced Plugin dependency before its peer has a built entry.
	const dependencies = { ...pkg.dependencies }
	for (const name of semantic.packageDependencies.keys()) delete dependencies[name]
	const collectOtherIssues = async (manifest: WorkspacePackageJson) => [
		...invalidImports,
		...(await readParaglideManifestIssues(root, manifest.imports, usesI18n)),
		...pluginDependencyIssues(manifest, semantic.packageDependencies, true),
		...pluginPublicationDependencyIssues(manifest, semantic.packageDependencies),
	]
	const otherIssues = await collectOtherIssues(pkg)
	let targetAnalysis
	try {
		targetAnalysis = analyzePluginTargets(
			packageJsonPath,
			{ ...pkg, dependencies },
			{ outDir, session: targetSession },
		)
		if (!fix && otherIssues.length === 0)
			assertManifestIssues(
				packageJsonPath,
				collectPluginTargetIssues(pkg, targetAnalysis).issues,
				false,
			)
	} catch (cause) {
		if (otherIssues.length === 0) throw new PluginPackageTargetError(pkg, cause)
		throw cause
	}
	const targetIssue = collectPluginTargetIssues(pkg, targetAnalysis)
	const issues = [...otherIssues, ...targetIssue.issues]
	const collect = async (manifest: WorkspacePackageJson) => [
		...(await collectOtherIssues(manifest)),
		...collectPluginTargetIssues(manifest, targetAnalysis).issues,
	]
	assertManifestIssues(packageJsonPath, issues, fix)
	if (fix && issues.length > 0) {
		await writeManifestIssues({ file: packageJsonPath, raw, issues, collect, log })
		return lintPluginPackage({ root, log, outDir, lint: explicitLint, targetSession: undefined })
	}
	for (const notice of targetIssue.notices) log(`[lint] ${notice}`)
	return {
		manifest: pkg,
		lint,
		sourceWitnesses: targetAnalysis.witnesses,
		companionEntries: targetAnalysis.companionEntries,
		verifiedSources,
	}
}
