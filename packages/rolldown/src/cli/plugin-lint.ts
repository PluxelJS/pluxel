import { createRequire } from 'node:module'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { applyEdits, modify } from 'jsonc-parser'
import {
	assertConfigDeclarationContracts,
	createConfigSchemaSourceResolver,
	extractConfigDeclarationFacts,
} from '../rolldown/plugins/configSourcePlugin'
import { parseStandaloneWithLang } from '../rolldown/plugins/pluginUtils'
import { inspectPluginPackage } from '../rolldown/plugins/pluginSemanticsPlugin'
import { runOxlint } from '../rolldown/plugins/lintGuardPlugin'
import { hasPluginHmrExport, readSourceExportEntries } from '../source-exports'
import { loadWorkspaceInfo } from '../workspace/info'
import { readRawManifest } from '../workspace/manifest'
import { discoverDefaultTsdownConfig } from './config'
import { assertControlExport, controlEntry } from './control-exports'
import { pluginDependencyIssues } from './rules/plugin-deps'
import type { BuildLogger } from './types'

function listLintSources(root: string, config: string, outputDir: string | undefined): string[] {
	const candidates = new Set<string>()
	const ignored = new Set<string>(['node_modules', 'dist', 'coverage'])
	function exclude(path: string) {
		const name = relative(root, path).split(sep).join('/')
		ignored.add('/' + name.replaceAll(/[\\*?[\]{}]/g, '\\$&'))
	}
	function visit(dir: string) {
		const entries = readdirSync(dir, { withFileTypes: true })
		if (dir !== root && entries.some((entry) => entry.name === 'package.json')) {
			exclude(dir)
			return
		}
		for (const entry of entries) {
			if (ignored.has(entry.name)) continue
			const file = join(dir, entry.name)
			if (
				entry.isSymbolicLink() ||
				(entry.isDirectory() && (entry.name.startsWith('.') || file === outputDir))
			) {
				exclude(file)
			} else if (entry.isDirectory()) {
				visit(file)
			} else if (
				entry.isFile() &&
				/\.[cm]?[jt]sx?$/.test(entry.name) &&
				!/\.d\.[cm]?ts$/.test(entry.name)
			) {
				candidates.add(file)
			}
		}
	}
	visit(root)
	if (candidates.size === 0) return []

	// Directory traversal honors ignores that explicit file arguments override. Prune
	// ownership boundaries first because Oxlint follows symlinks during discovery.
	const ignoreFile = join(root, '.gitignore')
	const listing = runOxlint(root, [
		'-c',
		config,
		'--debug=files',
		...(existsSync(ignoreFile) ? ['--ignore-path', ignoreFile] : []),
		...[...ignored].flatMap((pattern) => ['--ignore-pattern', pattern]),
		'.',
	])
	return listing
		.split(/\r?\n/)
		.map((file) => resolve(root, file))
		.filter((file) => candidates.has(file))
}

function lintSources(
	root: string,
	config: string,
	sources: string[],
	fix: boolean,
	log: BuildLogger,
): void {
	const args = ['-c', config, '--quiet']
	if (!fix) {
		runOxlint(root, [...args, ...sources])
		return
	}
	// Oxlint applies a single pass. Import/decorator edits can overlap another rule's edit,
	// and diagnostics on the old class can survive a successful decorator fix.
	const fingerprints = () =>
		sources.map((file) => createHash('sha256').update(readFileSync(file)).digest('hex'))
	let previous = fingerprints()
	const seen = new Set<string>()
	const changed = new Set<string>()
	for (;;) {
		const state = previous.join('')
		if (seen.has(state)) throw new Error(`Plugin lint fixes did not converge in ${root}`)
		seen.add(state)
		let failure: unknown
		try {
			runOxlint(root, [...args, '--fix', ...sources])
		} catch (cause) {
			failure = cause
		}
		const current = fingerprints()
		const edited = sources.filter((_, index) => current[index] !== previous[index])
		if (edited.length === 0) {
			if (failure) throw failure
			return
		}
		for (const file of edited) {
			if (!changed.has(file)) log(`Fixed ${relative(root, file)}`)
			changed.add(file)
		}
		previous = current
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
			await lintPluginPackage(dir, fix, log)
			checked++
		} catch (cause) {
			failures.push(`${dir}: ${cause instanceof Error ? cause.message : String(cause)}`)
		}
	}
	if (failures.length > 0) throw new Error(failures.join('\n\n'))
	return checked
}

/** Check one authoring package using the same declaration inventory as the build. */
export async function lintPluginPackage(
	root: string,
	fix: boolean,
	log: BuildLogger,
): Promise<void> {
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

	const marker = (pkg.pluxel as { control?: unknown } | undefined)?.control
	const expected = (await discoverDefaultTsdownConfig(root))
		? undefined
		: controlEntry('./dist/control')
	assertControlExport(pkg.exports, marker, 'exports', expected)
	assertControlExport(
		(pkg.publishConfig as { exports?: unknown } | undefined)?.exports,
		marker,
		'publishConfig.exports',
		expected,
	)

	const config = fileURLToPath(
		new URL('plugin-lint.config.mjs', import.meta.resolve('@pluxel/rolldown/package.json')),
	)
	const artifactRoot = (pkg.pluxel as { artifactRoot?: unknown } | undefined)?.artifactRoot
	const outputDir = typeof artifactRoot === 'string' ? resolve(root, artifactRoot) : undefined
	const sources = listLintSources(root, config, outputDir)
	if (sources.length === 0) throw new Error(`${packageJsonPath}: no Plugin source files to lint`)
	lintSources(root, config, sources, fix, log)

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
	for (const file of sources) {
		const code = await readFile(file, 'utf8')
		if (!code.includes('configs') && !code.includes('CONFIG_SCHEMA')) continue
		const ast = parseStandaloneWithLang(code, file)
		if (!ast) throw new TypeError(`${file}: cannot parse configuration declarations.`)
		const { module, declarations } = extractConfigDeclarationFacts(ast, code, file, (message) => {
			throw new TypeError(message)
		})
		await assertConfigDeclarationContracts(module, declarations, resolver)
	}
	const semantic = await inspectPluginPackage({ packageJsonPath })
	if (!semantic.definitions.some(({ kind }) => kind === 'plugin'))
		throw new Error(`${packageJsonPath}: public entries do not export a marked Plugin`)
	const issues = pluginDependencyIssues(pkg, semantic.packageDependencies, true)
	if (issues.length === 0) return
	if (!fix || issues.some((issue) => !issue.edit)) {
		throw new Error(
			[
				packageJsonPath,
				...issues.map(({ message }) => message),
				fix
					? 'Edit the unresolved declarations and rerun pluxel lint --fix.'
					: 'Run pluxel lint --fix to apply available repairs.',
			].join('\n'),
		)
	}
	const indent = raw.match(/^[ \t]+(?=")/m)?.[0] ?? '\t'
	const formattingOptions = {
		insertSpaces: !indent.includes('\t'),
		tabSize: indent.length,
		eol: raw.includes('\r\n') ? '\r\n' : '\n',
	}
	let next = raw
	for (const issue of issues) {
		const { path, value } = issue.edit!
		next = applyEdits(next, modify(next, path, value, { formattingOptions }))
	}
	const remaining = pluginDependencyIssues(JSON.parse(next), semantic.packageDependencies, true)
	if (remaining.length > 0)
		throw new Error(`${packageJsonPath}: ${remaining.map(({ message }) => message).join('\n')}`)
	const temporary = `${packageJsonPath}.${randomUUID()}.tmp`
	try {
		const { mode } = await stat(packageJsonPath)
		await writeFile(temporary, next, { flag: 'wx', mode })
		if ((await readFile(packageJsonPath, 'utf8')) !== raw)
			throw new Error(`${packageJsonPath} changed during lint. Rerun pluxel lint --fix.`)
		await rename(temporary, packageJsonPath)
	} finally {
		await rm(temporary, { force: true })
	}
	for (const { edit } of issues) {
		const { path, value } = edit!
		log(`package.json: ${path.join('.')} ${value === undefined ? 'removed' : `= ${value}`}`)
	}
}
