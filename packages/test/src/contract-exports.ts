import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const run = promisify(execFile)
const probe = `
import { readFile } from 'node:fs/promises'
import { registerHooks } from 'node:module'
import assert from 'node:assert/strict'

const { subpath, exports: names = [] } = JSON.parse(process.argv[1])
const { name } = JSON.parse(await readFile('package.json', 'utf8'))
assert.ok(name && subpath.startsWith('./'), 'Expected a named package and a ./contract subpath')
const entry = name + subpath.slice(1)
const main = import.meta.resolve(name)
const entryURL = import.meta.resolve(entry)
const loaded = new Set()
const specifiers = new Set()
const paths = new Map([[entryURL, entry]])
let rootImport
const hooks = registerHooks({
	resolve(specifier, context, next) {
		specifiers.add(specifier)
		const result = next(specifier, context)
		if (!paths.has(result.url)) {
			const parent = paths.get(context.parentURL) ?? context.parentURL
			paths.set(result.url, parent + ' -> ' + specifier)
		}
		return result
	},
	load(url, context, next) {
		if (url === main) {
			rootImport = entry + ' loads the package root: ' + paths.get(url)
			throw new Error(rootImport)
		}
		loaded.add(url)
		return next(url, context)
	},
})
const contract = await import(entry)
hooks.deregister()
// A caller may have caught a failed dynamic import during module initialization.
if (rootImport) throw new Error(rootImport)
if (names.length) {
	const root = await import(name)
	for (const key of names) {
		assert.ok(Object.hasOwn(contract, key) && Object.hasOwn(root, key), 'Missing shared export ' + key)
		assert.ok(contract[key] != null && contract[key] === root[key], 'Different contract identity for ' + key)
	}
}
process.stdout.write('\\n[pluxel:contract] ' + JSON.stringify({ main, entry: entryURL, loaded: [...loaded], specifiers: [...specifiers] }) + '\\n')
`

export type ContractExportsOptions = Readonly<{
	/** On-disk package directory containing package.json and the built distribution. */
	root: string
	subpath: `./${string}`
	/** Root re-exports to compare by identity. Omit to leave the root unevaluated. */
	exports?: readonly string[]
}>

export type ContractExportsReport = Readonly<{
	readonly main: string
	readonly entry: string
	/** Module URLs and specifiers observed during the initial subpath import only. */
	readonly loaded: readonly string[]
	readonly specifiers: readonly string[]
}>

/** Import a built package subpath first in a fresh Node process, then check its root re-exports. */
export async function assertContractExports(
	options: ContractExportsOptions,
): Promise<ContractExportsReport> {
	const { root, ...checks } = options
	const { stdout } = await run(
		process.execPath,
		['--input-type=module', '-e', probe, JSON.stringify(checks)],
		{
			cwd: root,
			timeout: 30_000,
			maxBuffer: 8 * 1024 * 1024,
		},
	)
	const prefix = '[pluxel:contract] '
	const report = stdout.split('\n').findLast((line) => line.startsWith(prefix))
	if (!report) throw new Error('Contract entry probe exited without a report')
	return JSON.parse(report.slice(prefix.length))
}
