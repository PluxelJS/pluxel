import ignore, { type Ignore } from 'ignore'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'

const sourceExtension = /\.(?:[jt]sx?|[cm][jt]s)$/
const nonExecutableSource = /(?:\.d\.[cm]?ts|\.typecheck\.(?:tsx?|[cm]ts))$/
const generatedDirectories = new Set(['node_modules', 'dist', 'coverage'])

type IgnoreScope = { directory: string; patterns: Ignore }

function readIgnore(directory: string): IgnoreScope | undefined {
	const path = join(directory, '.gitignore')
	try {
		return { directory, patterns: ignore({ ignorecase: false }).add(readFileSync(path, 'utf8')) }
	} catch (cause) {
		if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return undefined
		throw cause
	}
}

/** Files owned by this package, filtered by Git ignore rules in checkout and descendant directories. */
export function listLintSources(root: string, outputDirectories: ReadonlySet<string>): string[] {
	const ancestors: IgnoreScope[] = []
	for (let directory = root; !existsSync(join(directory, '.git'));) {
		const parent = dirname(directory)
		if (parent === directory) break
		const scope = readIgnore(parent)
		if (scope) ancestors.unshift(scope)
		directory = parent
	}

	const sources: string[] = []
	function visit(directory: string, inherited: readonly IgnoreScope[]): void {
		const entries = readdirSync(directory, { withFileTypes: true })
		if (directory !== root && entries.some((entry) => entry.name === 'package.json')) return
		const local = readIgnore(directory)
		const scopes = local ? [...inherited, local] : inherited
		function ignored(path: string, isDirectory: boolean): boolean {
			for (let index = scopes.length - 1; index >= 0; index--) {
				const scope = scopes[index]!
				const name = relative(scope.directory, path).split(sep).join('/')
				const result = scope.patterns.test(isDirectory ? name + '/' : name)
				if (result.ignored || result.unignored) return result.ignored
			}
			return false
		}

		for (const entry of entries) {
			const path = join(directory, entry.name)
			if (entry.isDirectory()) {
				if (
					entry.name.startsWith('.') ||
					generatedDirectories.has(entry.name) ||
					outputDirectories.has(path) ||
					ignored(path, true)
				)
					continue
				visit(path, scopes)
			} else if (
				entry.isFile() &&
				sourceExtension.test(entry.name) &&
				!nonExecutableSource.test(entry.name) &&
				!ignored(path, false)
			) {
				sources.push(path)
			}
		}
	}
	visit(root, ancestors)
	return sources.sort()
}
