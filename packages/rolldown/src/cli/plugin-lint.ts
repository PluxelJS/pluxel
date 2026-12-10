import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { visitorKeys } from 'oxc-parser'
import { analyzeConfigDeclarations, mayUseConfigs } from '../config-declarations'
import {
	isPluxelParaglideImport,
	paraglideImportIssue,
	readParaglideManifestIssues,
} from '../i18n/manifest'
import { analyzePluginTargets, type Witness } from '../plugin-targets/analysis'
import {
	assertConfigDeclarationContracts,
	createConfigSchemaSourceResolver,
	extractConfigDeclarationFacts,
} from '../rolldown/plugins/configSourcePlugin'
import { collectImportSpecifiers } from '../rolldown/plugins/importCollector'
import { inspectPluginPackage } from '../rolldown/plugins/pluginSemanticsPlugin'
import { parseSource, readLiteralString, walkAst } from '../rolldown/plugins/pluginUtils'
import { hasPluginHmrExport, readSourceExportEntries } from '../source-exports'
import { loadWorkspaceInfo } from '../workspace/info'
import { readRawManifest } from '../workspace/manifest'
import {
	authoringLocation,
	checkAuthoring,
	formatAuthoringDiagnostic,
} from '../workspace/oxlint/authoring'
import { pluxelRulePolicy } from '../workspace/oxlint/rule-set'
import type { OxNode } from '../workspace/oxlint/types'
import type { WorkspacePackageJson } from '../workspace/package-json'
import { discoverDefaultTsdownConfig } from './config'
import { assertPluginControlExports, controlEntry } from './control-exports'
import { listLintSources } from './lint-sources'
import {
	assertManifestIssues,
	resolveWritableManifest,
	writeManifestIssues,
	type ManifestIssue,
} from './manifest-issues'
import { pluginDependencyIssues, pluginPublicationDependencyIssues } from './rules/plugin-deps'
import { collectPluginTargetIssues } from './rules/plugin-targets'
import type { BuildLogger } from './types'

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

async function inspectAuthoringSources(sources: readonly string[], root: string, fix: boolean) {
	const diagnostics: string[] = []
	const fixCandidates = new Map<string, string>()
	const configDeclarations: ReturnType<typeof extractConfigDeclarationFacts>[] = []
	const invalidImports: ManifestIssue[] = []
	let usesI18n = false
	for (const file of sources) {
		const code = await readFile(file, 'utf8')
		const { program, error } = parseSource(code, file)
		if (error) {
			const { line, column } = authoringLocation(code, error.start)
			diagnostics.push(`${file}:${line}:${column + 1} ${error.message}`)
			continue
		}

		const ast = program as unknown as OxNode
		const issues = checkAuthoring(ast, code, file, 'all')
		if (issues.length > 0) {
			for (const issue of issues) diagnostics.push(formatAuthoringDiagnostic(issue, code, file))
			if (fix && issues.some(({ rule }) => pluxelRulePolicy[rule].remediation === 'fix'))
				fixCandidates.set(file, code)
			continue
		}
		if (code.includes('#i18n') || code.includes('\\')) {
			for (const specifier of collectI18nImports(program)) {
				usesI18n = true
				const issue = paraglideImportIssue(specifier)
				if (issue) invalidImports.push({ message: `${relative(root, file)}: ${issue}` })
			}
		}

		// Authoring already populated this Program's structural config facts.
		if (mayUseConfigs(code) && analyzeConfigDeclarations(ast, visitorKeys).fields.length > 0) {
			configDeclarations.push(
				extractConfigDeclarationFacts(program, code, file, (message) => {
					throw new TypeError(message)
				}),
			)
		}
	}
	return { diagnostics, fixCandidates, configDeclarations, invalidImports, usesI18n }
}

function runAuthoringFixer(root: string, files: readonly string[]): string | undefined {
	const config = fileURLToPath(
		new URL('plugin-lint.config.mjs', import.meta.resolve('@pluxel/rolldown/package.json')),
	)
	const vitePlusBin = fileURLToPath(import.meta.resolve('vite-plus/bin'))
	const result = spawnSync(
		process.execPath,
		[vitePlusBin, 'lint', '-c', config, '--quiet', '--fix', ...files],
		{ cwd: root, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 },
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

async function checkAuthoringSources(
	root: string,
	sources: readonly string[],
	fix: boolean,
	log: BuildLogger,
) {
	const seen = new Set<string>()
	const changed = new Set<string>()
	for (;;) {
		const facts = await inspectAuthoringSources(sources, root, fix)
		if (facts.diagnostics.length === 0) return facts
		const diagnostics = facts.diagnostics.join('\n')
		const candidates = [...facts.fixCandidates]
		if (candidates.length === 0) throw new Error(diagnostics)

		// An import edit and a decorator edit can overlap. Inspect the written text
		// again before attempting additional edits to the same file.
		const state = createHash('sha256').update(JSON.stringify(candidates)).digest('hex')
		if (seen.has(state))
			throw new Error(`Plugin lint fixes did not converge in ${root}\n${diagnostics}`)
		seen.add(state)
		const fixerFailure = runAuthoringFixer(
			root,
			candidates.map(([file]) => file),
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

export async function lintPluginWorkspace(
	root: string,
	fix: boolean,
	log: BuildLogger,
): Promise<number> {
	const workspace = await loadWorkspaceInfo(root)
	const failures: string[] = []
	let checked = 0
	for (const dir of [...new Set([workspace.root, ...workspace.packageDirs])].sort()) {
		try {
			const pkg =
				dir === workspace.root
					? workspace.manifest
					: readRawManifest(resolve(dir, 'package.json')).data
			if (!hasPluginHmrExport(pkg.exports)) continue
			log(`[lint] Checking ${pkg.name ?? dir}`)
			await lintPluginPackage({ root: dir, fix, log })
			checked++
		} catch (cause) {
			failures.push(`${dir}: ${cause instanceof Error ? cause.message : String(cause)}`)
		}
	}
	if (failures.length > 0) throw new Error(failures.join('\n\n'))
	return checked
}

export type CheckedPluginPackage = Readonly<{
	manifest: WorkspacePackageJson
	sourceWitnesses: readonly Witness[]
	companionEntries?: ReadonlySet<string>
}>

export class PluginPackageTargetError extends Error {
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
}: {
	root: string
	fix?: boolean
	log: BuildLogger
	outDir?: string
}): Promise<CheckedPluginPackage> {
	root = resolve(root)
	const packageJsonPath = resolve(root, 'package.json')
	const { data: pkg, raw } = readRawManifest(packageJsonPath)
	if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg))
		throw new Error(`${packageJsonPath}: expected a package manifest object`)
	const entries = readSourceExportEntries(pkg.exports, root, (message) => {
		throw new Error(`${packageJsonPath}: ${message}`)
	})
	if (entries.size === 0)
		throw new Error(`${packageJsonPath}: expected public Plugin source exports`)
	if (fix) await resolveWritableManifest(packageJsonPath)

	const output =
		outDir ?? ((await discoverDefaultTsdownConfig(root)) ? undefined : resolve(root, 'dist'))
	const artifactRoot = (pkg.pluxel as { artifactRoot?: unknown } | undefined)?.artifactRoot
	const outputDirectories = new Set<string>()
	if (output) outputDirectories.add(output)
	if (typeof artifactRoot === 'string') outputDirectories.add(resolve(root, artifactRoot))
	const artifactPath = output && relative(root, output).replaceAll('\\', '/')
	assertPluginControlExports(
		pkg,
		artifactPath === undefined
			? undefined
			: controlEntry(artifactPath ? `./${artifactPath}/control` : './control'),
	)

	const sources = listLintSources(root, outputDirectories)
	if (sources.length === 0) throw new Error(`${packageJsonPath}: no Plugin source files to lint`)
	const { configDeclarations, invalidImports, usesI18n } = await checkAuthoringSources(
		root,
		sources,
		fix,
		log,
	)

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

	const semantic = await inspectPluginPackage({ packageJsonPath })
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
		targetAnalysis = analyzePluginTargets(packageJsonPath, { ...pkg, dependencies }, { outDir })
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
		return lintPluginPackage({ root, log, outDir })
	}
	for (const notice of targetIssue.notices) log(`[lint] ${notice}`)
	return {
		manifest: pkg,
		sourceWitnesses: targetAnalysis.witnesses,
		companionEntries: targetAnalysis.companionEntries,
	}
}
