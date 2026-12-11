import { spawnSync } from 'node:child_process'
import { statSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, relative, resolve, sep } from 'node:path'
import { repositoryPackages, repositoryRoot } from './repository-packages.mjs'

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

function resolveEmittedDeclaration(packageRoot, distRoot, target) {
	if (typeof target !== 'string' || target.includes('*')) return undefined
	const abs = resolve(packageRoot, target)
	const relDist = relative(distRoot, abs)
	if (relDist.startsWith('..') || relDist === '') return undefined
	if (DTS_RE.test(abs)) return isFile(abs) ? abs : undefined
	for (const [jsRe, dtsExts] of JS_TO_DTS) {
		if (!jsRe.test(abs)) continue
		for (const ext of dtsExts) {
			const candidate = abs.replace(jsRe, ext)
			if (isFile(candidate)) return candidate
		}
	}
	return undefined
}

function toImportSpecifier(fromDir, dtsPath) {
	const rel = toPosix(relative(fromDir, dtsPath))
	const prefixed = rel.startsWith('.') ? rel : `./${rel}`
	return prefixed
		.replace(/\.d\.mts$/, '.mjs')
		.replace(/\.d\.cts$/, '.cjs')
		.replace(/\.d\.ts$/, '.js')
}

function resolveTscBin() {
	for (const base of [
		resolve(repositoryRoot, 'package.json'),
		resolve(repositoryRoot, 'packages/rolldown/package.json'),
	]) {
		try {
			const req = createRequire(base)
			return resolve(dirname(req.resolve('typescript/package.json')), 'bin/tsc')
		} catch {
			// Try next workspace base.
		}
	}
	return resolve(repositoryRoot, 'node_modules/.bin/tsc')
}

function collectOwnDiagnostics(output, tempRelPrefix) {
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
	return blocks
		.filter(({ file }) => {
			if (!file) return true
			if (file.startsWith(tempRelPrefix)) return true
			return !/(?:^|\/)node_modules\//.test(file)
		})
		.map(({ lines }) => lines.join('\n'))
}

const declarations = []
let checkedPackages = 0

for (const { kind, manifest, packageRoot } of repositoryPackages) {
	if (kind === 'root' || manifest.private === true) continue
	const distRoot = resolve(packageRoot, 'dist')
	if (!isDirectory(distRoot)) continue

	const rawTargets = new Set()
	collectExportTargets(manifest.exports, rawTargets)
	collectExportTargets(manifest.publishConfig?.exports, rawTargets)
	if (typeof manifest.types === 'string') rawTargets.add(manifest.types)
	if (typeof manifest.typings === 'string') rawTargets.add(manifest.typings)

	const pkgDeclarations = new Set()
	for (const target of rawTargets) {
		const resolved = resolveEmittedDeclaration(packageRoot, distRoot, target)
		if (resolved) pkgDeclarations.add(resolved)
	}
	if (pkgDeclarations.size === 0) continue
	checkedPackages++
	for (const dtsPath of [...pkgDeclarations].toSorted()) declarations.push(dtsPath)
}

if (declarations.length === 0) {
	process.stdout.write('Emitted declaration check skipped (no built dist declarations found)\n')
	process.exit(0)
}

const cacheParent = resolve(repositoryRoot, 'node_modules/.cache')
await mkdir(cacheParent, { recursive: true })
const tempDir = await mkdtemp(resolve(cacheParent, 'pluxel-dts-check-'))
const tempRelPrefix = `${toPosix(relative(repositoryRoot, tempDir))}/`

try {
	const probePath = resolve(tempDir, 'probe.ts')
	const tsconfigPath = resolve(tempDir, 'tsconfig.json')
	const probeLines = declarations.map(
		(dtsPath, index) =>
			`import type * as _d${index} from ${JSON.stringify(toImportSpecifier(tempDir, dtsPath))}`,
	)
	probeLines.push(
		`export type __Checked = [${declarations.map((_, index) => `typeof _d${index}`).join(', ')}]`,
	)
	await writeFile(probePath, `${probeLines.join('\n')}\n`, 'utf8')
	await writeFile(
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
		'utf8',
	)

	const tscBin = resolveTscBin()
	const result = spawnSync(
		process.execPath,
		[tscBin, '--noEmit', '--pretty', 'false', '-p', tsconfigPath],
		{
			cwd: repositoryRoot,
			encoding: 'utf8',
			maxBuffer: 16 * 1024 * 1024,
		},
	)
	if (result.error) throw result.error
	const rawOutput = [result.stdout?.trim(), result.stderr?.trim()].filter(Boolean).join('\n')
	const ownDiagnostics = result.status === 0 ? [] : collectOwnDiagnostics(rawOutput, tempRelPrefix)
	if (ownDiagnostics.length > 0 || (result.status !== 0 && !rawOutput)) {
		process.stderr.write(
			`Emitted declaration check failed:\n${ownDiagnostics.join('\n') || `tsc exited with ${result.status}`}\n`,
		)
		process.exitCode = 1
	} else {
		process.stdout.write(
			`Emitted declaration check passed (${declarations.length} declarations across ${checkedPackages} packages)\n`,
		)
	}
} finally {
	await rm(tempDir, { recursive: true, force: true })
}
