import { randomUUID } from 'node:crypto'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { serverFS } from 'tsrs/fs'
import { API, DiagnosticCategory } from 'tsrs/sync'
import {
	nativeConsumerPackages,
	repositoryPackages,
	repositoryRoot,
} from './repository-packages.mjs'

const DTS_RE = /\.d\.[cm]?ts$/
const IGNORED_CONDITIONS = new Set(['@pluxel/source', '@pluxel/hmr', 'development'])
const JS_TO_DTS = [
	[/\.mjs$/, ['.d.mts', '.d.ts']],
	[/\.cjs$/, ['.d.cts', '.d.ts']],
	[/\.js$/, ['.d.ts']],
]
const FILE_DIAGNOSTIC_RE = /^(.+?)\(\d+,\d+\): (?:error|warning) TS\d+:/

function isDirectory(path) {
	try {
		return statSync(path).isDirectory()
	} catch {
		return false
	}
}

function isFile(path) {
	try {
		return statSync(path).isFile()
	} catch {
		return false
	}
}

function toPosix(path) {
	return path.split(sep).join('/')
}

function isWithinDir(parentDir, candidate) {
	const rel = relative(parentDir, candidate)
	return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

function collectExportTargets(value, out) {
	if (typeof value === 'string') {
		out.add(value)
		return
	}
	if (!value || typeof value !== 'object') return
	if (Array.isArray(value)) {
		for (const item of value) collectExportTargets(item, out)
		return
	}
	for (const [key, entry] of Object.entries(value)) {
		if (IGNORED_CONDITIONS.has(key)) continue
		collectExportTargets(entry, out)
	}
}

function inspectExportTarget(packageRoot, distRoot, target) {
	if (typeof target !== 'string' || target.includes('*')) return { kind: 'ignore' }
	const abs = resolve(packageRoot, target)
	const relDist = relative(distRoot, abs)
	if (relDist.startsWith('..') || relDist === '' || isAbsolute(relDist)) return { kind: 'ignore' }
	if (DTS_RE.test(abs)) {
		return isFile(abs) ? { kind: 'found', path: abs } : { kind: 'missing', path: abs }
	}
	for (const [jsRe, dtsExts] of JS_TO_DTS) {
		if (!jsRe.test(abs)) continue
		for (const ext of dtsExts) {
			const candidate = abs.replace(jsRe, ext)
			if (isFile(candidate)) return { kind: 'found', path: candidate }
		}
	}
	return { kind: 'ignore' }
}

function toImportSpecifier(fromDir, dtsPath) {
	const rel = toPosix(relative(fromDir, dtsPath))
	const prefixed = rel.startsWith('.') ? rel : `./${rel}`
	return prefixed
		.replace(/\.d\.mts$/, '.mjs')
		.replace(/\.d\.cts$/, '.cjs')
		.replace(/\.d\.ts$/, '.js')
}

function flattenDiagnosticText(diagnostic) {
	const parts = [diagnostic.text]
	if (diagnostic.messageChain) {
		for (const child of diagnostic.messageChain) {
			parts.push(flattenDiagnosticText(child))
		}
	}
	return parts.join('\n')
}

function formatNativeDiagnostic(diagnostic, root, virtualFiles) {
	const text = flattenDiagnosticText(diagnostic)
	if (!diagnostic.fileName) {
		return `error TS${diagnostic.code}: ${text}`
	}
	const file = toPosix(relative(root, diagnostic.fileName))
	let lineCol = ''
	if (typeof diagnostic.pos === 'number' && diagnostic.pos >= 0) {
		const content =
			virtualFiles.get(resolve(diagnostic.fileName)) ??
			(() => {
				try {
					return readFileSync(diagnostic.fileName, 'utf8')
				} catch {
					return undefined
				}
			})()
		if (typeof content === 'string') {
			const prefix = content.slice(0, diagnostic.pos)
			const line = (prefix.match(/\n/g)?.length ?? 0) + 1
			const column = prefix.length - prefix.lastIndexOf('\n')
			lineCol = `(${line},${column})`
		}
	}
	return `${file}${lineCol}: error TS${diagnostic.code}: ${text}`
}

export function resolveScopePackages(packages, scope = 'workspace') {
	if (scope !== 'workspace' && scope !== 'ci' && scope !== 'plugins') {
		throw new Error(`Unsupported scope "${scope}". Expected workspace, ci, or plugins.`)
	}
	return packages.filter(({ kind, manifest }) => {
		if (kind === 'root' || manifest.private === true) return false
		if (scope === 'ci') return !nativeConsumerPackages.has(manifest.name)
		if (scope === 'plugins') return kind === 'plugin' && !nativeConsumerPackages.has(manifest.name)
		return true
	})
}

export function collectPackageDeclarations(packages, root = repositoryRoot) {
	const declarations = []
	const missingDeclarations = []
	let checkedPackages = 0

	for (const { manifest, packageRoot } of packages) {
		const distRoot = resolve(packageRoot, 'dist')
		if (!isDirectory(distRoot)) continue

		const rawTargets = new Set()
		collectExportTargets(manifest.exports, rawTargets)
		collectExportTargets(manifest.publishConfig?.exports, rawTargets)
		if (typeof manifest.types === 'string') rawTargets.add(manifest.types)
		if (typeof manifest.typings === 'string') rawTargets.add(manifest.typings)

		const pkgDeclarations = new Set()
		for (const target of rawTargets) {
			const outcome = inspectExportTarget(packageRoot, distRoot, target)
			if (outcome.kind === 'found') pkgDeclarations.add(outcome.path)
			else if (outcome.kind === 'missing') {
				missingDeclarations.push(
					`${manifest.name ?? toPosix(relative(root, packageRoot))}: missing declared declaration ${toPosix(relative(root, outcome.path))}`,
				)
			}
		}
		if (pkgDeclarations.size === 0) continue
		checkedPackages++
		for (const dtsPath of [...pkgDeclarations].toSorted()) declarations.push(dtsPath)
	}

	return {
		declarations,
		missingDeclarations: [...new Set(missingDeclarations)].toSorted(),
		checkedPackages,
	}
}

function isThirdPartyNodeModulesFile(file, root) {
	if (!/(?:^|\/)node_modules\//.test(file)) return false
	const abs = resolve(root, file)
	try {
		const real = realpathSync(abs)
		const realRoot = realpathSync(root)
		// Symlinked workspace packages resolve inside the repository outside node_modules.
		if (isWithinDir(realRoot, real)) {
			const relReal = toPosix(relative(realRoot, real))
			if (!/(?:^|\/)node_modules\//.test(relReal)) return false
		}
	} catch {
		// Unresolvable path keeps its lexical node_modules classification.
	}
	return true
}

export function collectOwnDiagnostics(output, tempDirOrPrefix, root = repositoryRoot) {
	const blocks = []
	for (const line of output.split(/\r?\n/)) {
		if (!line) continue
		if (/^\s/.test(line) && blocks.length > 0) {
			blocks[blocks.length - 1].lines.push(line)
			continue
		}
		const match = FILE_DIAGNOSTIC_RE.exec(line)
		const file = match ? match[1].replaceAll('\\', '/') : undefined
		blocks.push({ file, lines: [line] })
	}
	const tempAbs = isAbsolute(tempDirOrPrefix) ? tempDirOrPrefix : resolve(root, tempDirOrPrefix)
	const realTempDir = (() => {
		try {
			return realpathSync(tempAbs)
		} catch {
			return tempAbs
		}
	})()
	const tempRelPrefix = `${toPosix(relative(root, tempAbs)).replace(/\/+$/, '')}/`
	const isTempProbeFile = (file) => {
		if (file.startsWith(tempRelPrefix)) return true
		const abs = resolve(root, file)
		if (isWithinDir(tempAbs, abs)) return true
		try {
			return isWithinDir(realTempDir, realpathSync(abs))
		} catch {
			return false
		}
	}
	const ownDiagnostics = []
	let externalDiagnostics = 0
	for (const { file, lines } of blocks) {
		if (!file || isTempProbeFile(file) || !isThirdPartyNodeModulesFile(file, root)) {
			ownDiagnostics.push(lines.join('\n'))
		} else {
			externalDiagnostics++
		}
	}
	return { ownDiagnostics, externalDiagnostics }
}

export async function runEmittedDeclarationCheck({
	packages = repositoryPackages,
	scope = 'workspace',
	root = repositoryRoot,
} = {}) {
	const selected = resolveScopePackages(packages, scope)
	const { declarations, missingDeclarations, checkedPackages } = collectPackageDeclarations(
		selected,
		root,
	)

	if (missingDeclarations.length > 0) {
		return {
			ok: false,
			checkedPackages,
			declarationCount: declarations.length,
			message: `Emitted declaration check failed (missing declared outputs):\n- ${missingDeclarations.join('\n- ')}`,
		}
	}

	if (declarations.length === 0) {
		return {
			ok: true,
			checkedPackages: 0,
			declarationCount: 0,
			message: `Emitted declaration check skipped (no built dist declarations found for scope=${scope})`,
		}
	}

	const virtualDir = resolve(root, `node_modules/.cache/pluxel-dts-check-${randomUUID()}`)
	const probePath = resolve(virtualDir, 'probe.ts')
	const tsconfigPath = resolve(virtualDir, 'tsconfig.json')
	const probeLines = declarations.map(
		(dtsPath, index) =>
			`import type * as _d${index} from ${JSON.stringify(toImportSpecifier(virtualDir, dtsPath))}`,
	)
	probeLines.push(
		`export type __Checked = [${declarations.map((_, index) => `typeof _d${index}`).join(', ')}]`,
	)
	const virtualFiles = new Map([
		[probePath, `${probeLines.join('\n')}\n`],
		[
			tsconfigPath,
			`${JSON.stringify(
				{
					compilerOptions: {
						target: 'ESNext',
						module: 'ESNext',
						moduleResolution: 'bundler',
						customConditions: [],
						lib: ['ESNext', 'DOM', 'DOM.Iterable'],
						strict: true,
						skipLibCheck: false,
						noEmit: true,
					},
					files: ['./probe.ts'],
				},
				null,
				2,
			)}\n`,
		],
	])

	const api = new API({
		cwd: root,
		fs: {
			fileExists: (path) => (virtualFiles.has(resolve(path)) ? true : serverFS.useOS),
			readFile: (path) => virtualFiles.get(resolve(path)) ?? serverFS.useOS,
			directoryExists: (path) => (resolve(path) === virtualDir ? true : serverFS.useOS),
			getAccessibleEntries: serverFS.useOS,
			realpath: (path) =>
				virtualFiles.has(resolve(path)) || resolve(path) === virtualDir
					? resolve(path)
					: serverFS.useOS,
			stat: serverFS.useOS,
			writeFile: serverFS.useOS,
			removeFile: serverFS.useOS,
		},
	})
	let snapshot
	try {
		snapshot = api.createSnapshot({ openProjects: [tsconfigPath] })
		const project = snapshot.getConfiguredProject(tsconfigPath)
		if (!project) {
			throw new Error(`tsrs did not open declaration check project ${tsconfigPath}`)
		}
		const errorDiagnostics = [
			...project.program.getConfigFileParsingDiagnostics(),
			...project.program.getProgramDiagnostics(),
			...project.program.getGlobalDiagnostics(),
			...project.program.getSyntacticDiagnostics(),
			...project.program.getSemanticDiagnostics(),
		].filter((item) => item.category === DiagnosticCategory.Error)

		const ownDiagnostics = []
		let externalDiagnostics = 0
		for (const diagnostic of errorDiagnostics) {
			const file = diagnostic.fileName ? toPosix(relative(root, diagnostic.fileName)) : undefined
			const isProbe =
				diagnostic.fileName !== undefined && resolve(diagnostic.fileName) === probePath
			if (!file || isProbe || !isThirdPartyNodeModulesFile(file, root)) {
				ownDiagnostics.push(formatNativeDiagnostic(diagnostic, root, virtualFiles))
			} else {
				externalDiagnostics++
			}
		}
		if (ownDiagnostics.length > 0) {
			return {
				ok: false,
				checkedPackages,
				declarationCount: declarations.length,
				message: `Emitted declaration check failed:\n${ownDiagnostics.join('\n')}`,
			}
		}
		const ignoredNote =
			externalDiagnostics > 0
				? ` (${externalDiagnostics} third-party node_modules diagnostics ignored)`
				: ''
		return {
			ok: true,
			checkedPackages,
			declarationCount: declarations.length,
			message: `Emitted declaration check passed (${declarations.length} declarations across ${checkedPackages} packages, scope=${scope})${ignoredNote}`,
		}
	} finally {
		snapshot?.dispose()
		api.close()
	}
}

function parseCliScope(argv) {
	const { values } = parseArgs({
		args: argv,
		options: {
			scope: { type: 'string', default: 'workspace' },
		},
		allowPositionals: false,
	})
	return values.scope
}

const isEntryPoint =
	process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (isEntryPoint) {
	const scope = parseCliScope(process.argv.slice(2))
	const outcome = await runEmittedDeclarationCheck({ scope })
	if (outcome.ok) {
		process.stdout.write(`${outcome.message}\n`)
	} else {
		process.stderr.write(`${outcome.message}\n`)
		process.exitCode = 1
	}
}
