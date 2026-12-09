import { randomUUID } from 'node:crypto'
import { chmod, lstat, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { sep } from 'node:path'
import { applyEdits, findNodeAtLocation, getNodeValue, modify, parseTree } from 'jsonc-parser'
import type { WorkspacePackageJson } from '../workspace/package-json'
import type { BuildLogger } from './types'

export type ManifestIssue = Readonly<{
	message: string
	/** An omitted value removes the property. Issues without edits require author input. */
	edit?: Readonly<{ path: string[]; value?: unknown }>
}>

export function assertManifestIssues(
	file: string,
	issues: readonly ManifestIssue[],
	fix: boolean,
): void {
	if (issues.length === 0 || (fix && issues.every(({ edit }) => edit))) return
	throw new Error(
		[
			file,
			...issues.map(({ message }) => message),
			fix
				? 'Edit the unresolved declarations and rerun pluxel lint --fix.'
				: 'Run pluxel lint --fix to apply available repairs.',
		].join('\n'),
	)
}

export async function resolveWritableManifest(file: string): Promise<string> {
	const canonical = await realpath(file)
	const info = await lstat(file)
	if (
		file.split(sep).includes('node_modules') ||
		canonical.split(sep).includes('node_modules') ||
		!info.isFile()
	) {
		throw new Error(`${file}: lint --fix requires a package.json owned by a source directory.`)
	}
	return canonical
}

/** Apply one set of reviewed edits to the same bytes that the rules inspected. */
export async function writeManifestIssues(input: {
	file: string
	raw: string
	issues: readonly ManifestIssue[]
	collect(manifest: WorkspacePackageJson): Promise<readonly ManifestIssue[]>
	log: BuildLogger
}): Promise<void> {
	const { file, raw, issues, collect, log } = input
	if (issues.length === 0) return
	assertManifestIssues(file, issues, true)
	const canonical = await resolveWritableManifest(file)
	const indent = raw.match(/^[ \t]+(?=")/m)?.[0] ?? '\t'
	const formattingOptions = {
		insertSpaces: !indent.includes('\t'),
		tabSize: indent.length,
		eol: raw.includes('\r\n') ? '\r\n' : '\n',
	}
	let next = raw
	for (const { edit } of issues) {
		next = applyEdits(next, modify(next, edit!.path, edit!.value, { formattingOptions }))
	}
	const remaining = await collect(JSON.parse(next))
	assertManifestIssues(file, remaining, false)
	const temporary = `${canonical}.${randomUUID()}.tmp`
	try {
		const { mode } = await lstat(canonical)
		await writeFile(temporary, next, { flag: 'wx', mode })
		await chmod(temporary, mode)
		if ((await readFile(canonical, 'utf8')) !== raw)
			throw new Error(`${file} changed during lint. Rerun pluxel lint --fix.`)
		await rename(temporary, canonical)
	} finally {
		await rm(temporary, { force: true })
	}
	const previous = parseTree(raw)!
	for (const { edit } of issues) {
		const { path, value } = edit!
		const field = path.map((key) => `[${JSON.stringify(key)}]`).join('')
		const before = findNodeAtLocation(previous, path)
		if (before) log(`- package.json${field} = ${JSON.stringify(getNodeValue(before))}`)
		if (value !== undefined) log(`+ package.json${field} = ${JSON.stringify(value)}`)
	}
}
