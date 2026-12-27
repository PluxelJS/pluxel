import { SyntaxKind, type Node, type SourceFile } from 'typescript/ast'
import { serverFS } from 'typescript/fs'
import { API } from 'typescript/sync'
import { describe, expect, it } from 'vitest'
import { commentDirectiveLines, isImportSuppressed } from '../src/control/generate'

function checkSuppressed(source: string): boolean {
	const cwd = '/virtual-control-directives'
	const tsconfigPath = `${cwd}/tsconfig.json`
	const filePath = `${cwd}/index.d.ts`
	const api = new API({
		cwd,
		fs: {
			readFile(path) {
				if (path === tsconfigPath) {
					return JSON.stringify({
						compilerOptions: {
							target: 'ESNext',
							module: 'ESNext',
							moduleResolution: 'bundler',
							types: [],
							noLib: true,
						},
						files: ['index.d.ts'],
					})
				}
				if (path === filePath) return source
				return undefined
			},
			fileExists(path) {
				return path === tsconfigPath || path === filePath
			},
			directoryExists: serverFS.useOS,
			getAccessibleEntries: serverFS.useOS,
			realpath: serverFS.useOS,
			stat: serverFS.useOS,
			writeFile: serverFS.useOS,
			removeFile: serverFS.useOS,
		},
	})
	try {
		using snapshot = api.createSnapshot({ openProjects: [tsconfigPath] })
		const file = snapshot
			.getConfiguredProject(tsconfigPath)!
			.program.getSourceFile(filePath) as SourceFile
		let found: Node | undefined
		const visit = (node: Node) => {
			if (found) return
			if (node.kind === SyntaxKind.ImportType) {
				node.forEachChild((child) => {
					if (child.kind === SyntaxKind.LiteralType) {
						child.forEachChild((literal) => {
							if (literal.kind === SyntaxKind.StringLiteral) found = literal
						})
					}
				})
				return
			}
			node.forEachChild(visit)
		}
		visit(file)
		if (!found) throw new Error('Expected an ImportType string literal node in fixture source')
		const directives = commentDirectiveLines(file)
		return isImportSuppressed(file, found, directives)
	} finally {
		api.close()
	}
}

describe('control comment directive suppression', () => {
	const body =
		"type OptionalElectron = typeof import('control-test-electron');\nexport interface OptionalSdk { readonly electron: OptionalElectron }\n"

	it.each([
		['no directive', body],
		['string literal resembling a directive', 'export type Example = "// @ts-ignore";\n' + body],
		[
			'directive attached to an unrelated declaration',
			'// @ts-ignore\nexport declare const unrelated: unknown;\n' + body,
		],
		[
			'directive separated from the actual import line',
			'// @ts-ignore\n' + body.replace(' = typeof', ' =\n typeof'),
		],
	])('does not suppress missing external types when there is %s', (_label, source) => {
		expect(checkSuppressed(source)).toBe(false)
	})

	it.each([
		['@ts-ignore on preceding line', '// @ts-ignore optional SDK\n' + body],
		[
			'@ts-expect-error separated only by blank lines and comments',
			'// @ts-expect-error optional dependency\n\n// retained comment\n' + body,
		],
	])('suppresses missing external types for %s', (_label, source) => {
		expect(checkSuppressed(source)).toBe(true)
	})
})
