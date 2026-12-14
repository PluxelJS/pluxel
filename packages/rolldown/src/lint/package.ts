import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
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
import type { BuildLogger } from '../cli/types'
import { parseSource, readLiteralString, walkAst, type EstreeNode } from '../compiler/ast'
import { analyzeConfigDeclarations, mayUseConfigs } from '../compiler/config-declarations'
import {
	assertConfigDeclarationContracts,
	createConfigSchemaSourceResolver,
	extractConfigDeclarationFacts,
} from '../compiler/config-schema'
import { collectImportSpecifiers } from '../compiler/imports'
import { inspectPluginPackage } from '../compiler/semantics'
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
import { formatLintDiagnostic, lintSource, sourceLocation } from './checker'
import { pluxelRulePolicy, resolveLintGroups, type PluxelLintGroups } from './rule-set'
import { listLintSources } from './sources'

function collectI18nImports(ast: NonNullable<ReturnType<typeof parseSource>['program']>) {
	const specifiers = new Set(
		collectImportSpecifiers(ast)
			.map(({ specifier }) => specifier)
			.filter(isPluxelParaglideImport),
	)
	walkAst(ast, (node) => {
		let source: unknown
		if (node.type === 'TSImportType') source = node.source
		if (node.type === 'TSExternalModuleReference') source = node.expression
		if (
			node.type === 'CallExpression' &&
			(node.callee as { type?: string; name?: string } | undefined)?.type === 'Identifier' &&
			(node.callee as { type?: string; name?: string }).name === 'require' &&
			Array.isArray(node.arguments)
		) {
			source = node.arguments[0]
		}
		if (source === undefined) return
		const specifier = readLiteralString(source)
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

async function inspectSources({
	root,
	sources,
	fix,
	lint,
	inspectPluginFacts,
}: SourceCheckOptions) {
	const diagnostics: string[] = []
	const fixCandidates = new Map<string, string>()
	const verifiedSources = new Map<string, string>()
	const configDeclarations: ReturnType<typeof extractConfigDeclarationFacts>[] = []
	const invalidImports: ManifestIssue[] = []
	let usesI18n = false
	for (const file of sources) {
		const code = await readFile(file, 'utf8')
		const { program, error } = parseSource(code, file)
		if (error) {
			const { line, column } = sourceLocation(code, error.start)
			diagnostics.push(`${file}:${line}:${column + 1} ${error.message}`)
			continue
		}

		const issues = lintSource(program, code, file, lint)
		if (issues.length > 0) {
			for (const issue of issues) diagnostics.push(formatLintDiagnostic(issue, code, file))
			if (fix && issues.some(({ rule }) => pluxelRulePolicy[rule].remediation === 'fix'))
				fixCandidates.set(file, code)
			continue
		}
		verifiedSources.set(resolve(file), code)
		if (!inspectPluginFacts) continue
		if (code.includes('#i18n') || code.includes('\\')) {
			for (const specifier of collectI18nImports(program)) {
				usesI18n = true
				const issue = paraglideImportIssue(specifier)
				if (issue) invalidImports.push({ message: `${relative(root, file)}: ${issue}` })
			}
		}

		// Source lint already populated this Program's structural config facts.
		if (
			mayUseConfigs(code) &&
			analyzeConfigDeclarations(program as unknown as EstreeNode, visitorKeys).fields.length > 0
		) {
			configDeclarations.push(
				extractConfigDeclarationFacts(program, code, file, (message) => {
					throw new TypeError(message)
				}),
			)
		}
	}
	return {
		diagnostics,
		fixCandidates,
		verifiedSources,
		configDeclarations,
		invalidImports,
		usesI18n,
	}
}

function runSourceFixer(
	root: string,
	files: readonly string[],
	lint: PluxelLintGroups,
): string | undefined {
	const config = fileURLToPath(
		new URL('plugin-lint.config.mjs', import.meta.resolve('@pluxel/rolldown/package.json')),
	)
	const vitePlusBin = fileURLToPath(import.meta.resolve('vite-plus/bin'))
	const result = spawnSync(
		process.execPath,
		[vitePlusBin, 'lint', '-c', config, '--quiet', '--fix', ...files],
		{
			cwd: root,
			encoding: 'utf8',
			maxBuffer: 4 * 1024 * 1024,
			env: { ...process.env, PLUXEL_SOURCE_FIXER_LINT: JSON.stringify(lint) },
		},
	)
	if (result.error)
		throw new Error('Could not run the Pluxel source fixer', { cause: result.error })
	if (result.status !== 0)
		return (
			[result.stderr.trim(), result.stdout.trim()].filter(Boolean).join('\n') ||
			`Pluxel source fixer exited with ${result.signal ?? result.status}`
		)
	return undefined
}

async function checkSources(options: SourceCheckOptions) {
	const { root, lint, log } = options
	const seen = new Set<string>()
	const changed = new Set<string>()
	for (;;) {
		const facts = await inspectSources(options)
		if (facts.diagnostics.length === 0) return facts
		const diagnostics = facts.diagnostics.join('\n')
		const candidates = [...facts.fixCandidates]
		if (candidates.length === 0) throw new Error(diagnostics)

		// An import edit and a decorator edit can overlap. Inspect the written text
		// again before attempting additional edits to the same file.
		const state = createHash('sha256').update(JSON.stringify(candidates)).digest('hex')
		if (seen.has(state))
			throw new Error(`Source lint fixes did not converge in ${root}\n${diagnostics}`)
		seen.add(state)
		const fixerFailure = runSourceFixer(
			root,
			candidates.map(([file]) => file),
			lint,
		)
		let edited = false
		for (const [file, previous] of candidates) {
			if ((await readFile(file, 'utf8')) === previous) continue
			edited = true
			if (!changed.has(file)) log(`Fixed ${relative(root, file)}`)
			changed.add(file)
		}
		if (!edited) throw new Error(diagnostics, { cause: fixerFailure && new Error(fixerFailure) })
	}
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
	const { configDeclarations, invalidImports, usesI18n, verifiedSources } = await checkSources({
		root,
		sources,
		fix,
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
	for (const { module, declarations } of configDeclarations)
		await assertConfigDeclarationContracts(module, declarations, resolver)

	const semantic = await inspectPluginPackage({ packageJsonPath, cacheAst: true })
	if (!semantic.definitions.some(({ kind }) => kind === 'plugin'))
		throw new Error(`${packageJsonPath}: public entries do not export a marked Plugin`)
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
