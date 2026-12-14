import {
	mkdtempSync,
	existsSync,
	cpSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
	symlinkSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import {
	developmentSource,
	setupDevelopmentWorkspace,
	diagnoseDevelopmentWorkspace,
} from '../src/workspace/setup'
const roots: string[] = []
function fixture() {
	const root = mkdtempSync(resolve(tmpdir(), 'pluxel-setup-'))
	roots.push(root)
	writeFileSync(resolve(root, 'package.json'), '{}')
	return root
}
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
it('links one upstream source, preserves project instructions and is repeatable', () => {
	const root = fixture()
	const manifest = JSON.stringify({ scripts: { check: 'vp check', fix: 'vp check --fix' } })
	writeFileSync(resolve(root, 'package.json'), manifest)
	writeFileSync(resolve(root, 'AGENTS.md'), '# Business rules\nKeep data.\n')
	setupDevelopmentWorkspace(root)
	const agents = readFileSync(resolve(root, 'AGENTS.md'), 'utf8')
	setupDevelopmentWorkspace(root)
	expect(readFileSync(resolve(root, 'AGENTS.md'), 'utf8')).toBe(agents)
	expect(agents).toContain('Keep data.')
	expect(readFileSync(resolve(root, 'package.json'), 'utf8')).toBe(manifest)
	expect(agents).toContain('vp exec pluxel lint --root')
	expect(agents).toContain('--fix')
	expect(agents).toContain('PLUXEL_SOURCE_MODE=archive')
	expect(agents).toContain('.agents/skills/pluxel-development/SKILL.md')
	expect(realpathSync(resolve(root, 'docs/pluxel'))).toBe(resolve(developmentSource().root, 'docs'))
	expect(diagnoseDevelopmentWorkspace(root)).toEqual([])
	rmSync(resolve(root, '.agents/skills/pluxel-development'))
	expect(diagnoseDevelopmentWorkspace(root).join()).toContain('resource mismatch')
})
it('refreshes only the managed block and preserves the surrounding bytes and CRLF', () => {
	const root = fixture()
	const path = resolve(root, 'AGENTS.md')
	const before = '# Business  \r\n\r\n'
	const after = '\r\nCustom trailing text  \r\n'
	writeFileSync(
		path,
		before + '<!-- pluxel:development -->\r\noutdated\r\n<!-- /pluxel:development -->' + after,
	)
	setupDevelopmentWorkspace(root)
	const expected = readFileSync(path, 'utf8')
	expect(expected.startsWith(before)).toBe(true)
	expect(expected.endsWith(after)).toBe(true)
	expect(expected.replaceAll('\r\n', '')).not.toContain('\n')
	writeFileSync(path, expected.replace('pluxel-development skill', 'outdated instructions'))
	expect(diagnoseDevelopmentWorkspace(root).join()).toMatch(/Managed instructions need refresh/)
	setupDevelopmentWorkspace(root)
	expect(readFileSync(path, 'utf8')).toBe(expected)
	writeFileSync(path, before + after)
	expect(diagnoseDevelopmentWorkspace(root).join()).toMatch(/Managed instructions need refresh/)
})
it.each([
	'<!-- /pluxel:development --><!-- pluxel:development -->',
	'<!-- pluxel:development -->',
	'<!-- pluxel:development --><!-- /pluxel:development --><!-- pluxel:development --><!-- /pluxel:development -->',
])('rejects ambiguous ownership before setup writes anything: %s', (markers) => {
	const root = fixture()
	writeFileSync(resolve(root, 'AGENTS.md'), markers)
	expect(() => setupDevelopmentWorkspace(root)).toThrow(/Malformed Pluxel AGENTS block/)
	expect(readFileSync(resolve(root, 'AGENTS.md'), 'utf8')).toBe(markers)
	expect(existsSync(resolve(root, '.pluxel'))).toBe(false)
})
it('refuses unowned files and links without creating setup state', () => {
	const root = fixture()
	mkdirSync(resolve(root, 'docs'))
	writeFileSync(resolve(root, 'docs/pluxel'), 'mine')
	expect(() => setupDevelopmentWorkspace(root)).toThrow(/unmanaged/)
	expect(readFileSync(resolve(root, 'docs/pluxel'), 'utf8')).toBe('mine')
	rmSync(resolve(root, 'docs/pluxel'))
	symlinkSync(resolve(developmentSource().root, 'docs'), resolve(root, 'docs/pluxel'))
	expect(() => setupDevelopmentWorkspace(root)).toThrow(/unmanaged/)
})
it('rejects a different Git checkout', () => {
	const root = fixture()
	setupDevelopmentWorkspace(root)
	expect(
		diagnoseDevelopmentWorkspace(root, { ...developmentSource(), root: fixture() }).join(),
	).toContain('source mismatch')
})
it('uses packaged resources without a Git checkout', () => {
	const root = fixture(),
		pkg = fixture()
	mkdirSync(resolve(pkg, 'dist/resources/docs/development'), { recursive: true })
	writeFileSync(resolve(pkg, 'dist/resources/docs/development/index.md'), 'docs')
	mkdirSync(resolve(pkg, 'dist/resources/skill'), { recursive: true })
	writeFileSync(resolve(pkg, 'dist/resources/skill/SKILL.md'), 'skill')
	const source = { kind: 'release' as const, root: pkg, version: '1.0.0' }
	setupDevelopmentWorkspace(root, source)
	expect(diagnoseDevelopmentWorkspace(root, source)).toEqual([])
	const peerCopy = fixture()
	cpSync(resolve(pkg, 'dist'), resolve(peerCopy, 'dist'), { recursive: true })
	const caller = { ...source, root: peerCopy }
	expect(diagnoseDevelopmentWorkspace(root, caller)).toEqual([])
	expect(diagnoseDevelopmentWorkspace(root, { ...caller, version: '2.0.0' }).join()).toMatch(
		/need refresh/,
	)
	rmSync(resolve(root, 'docs/pluxel'))
	symlinkSync(resolve(peerCopy, 'dist/resources/docs'), resolve(root, 'docs/pluxel'), 'dir')
	expect(diagnoseDevelopmentWorkspace(root, caller).join()).toMatch(/resource mismatch/)
})
it('switches release bindings to a Git checkout only when switchCheckout is enabled', () => {
	const gitSource = developmentSource()
	const createReleaseFixture = (root: string) => {
		const releaseRoot = resolve(root, '.ci/pluxel/node_modules/@pluxel/cli')
		mkdirSync(resolve(releaseRoot, 'dist/resources/docs/development'), { recursive: true })
		writeFileSync(resolve(releaseRoot, 'dist/resources/docs/development/index.md'), 'docs')
		mkdirSync(resolve(releaseRoot, 'dist/resources/skill'), { recursive: true })
		writeFileSync(resolve(releaseRoot, 'dist/resources/skill/SKILL.md'), 'skill')
		return { kind: 'release' as const, root: releaseRoot, version: '1.0.0' }
	}

	const intactRoot = fixture()
	const intactRelease = createReleaseFixture(intactRoot)
	setupDevelopmentWorkspace(intactRoot, intactRelease)
	expect(() => setupDevelopmentWorkspace(intactRoot, gitSource)).toThrow(/source mismatch/)
	expect(diagnoseDevelopmentWorkspace(intactRoot, gitSource).join()).toContain('source mismatch')

	setupDevelopmentWorkspace(intactRoot, gitSource, undefined, true)
	expect(realpathSync(resolve(intactRoot, 'docs/pluxel'))).toBe(resolve(gitSource.root, 'docs'))
	expect(realpathSync(resolve(intactRoot, '.agents/skills/pluxel-development'))).toBe(
		resolve(gitSource.root, '.agents/skills/pluxel-development'),
	)
	expect(JSON.parse(readFileSync(resolve(intactRoot, '.pluxel/development.json'), 'utf8'))).toEqual(
		{
			version: 1,
			source: gitSource,
			complete: true,
		},
	)
	expect(diagnoseDevelopmentWorkspace(intactRoot, gitSource)).toEqual([])
	expect(() => setupDevelopmentWorkspace(intactRoot, intactRelease, undefined, true)).toThrow(
		/source mismatch/,
	)

	const brokenRoot = fixture()
	const brokenRelease = createReleaseFixture(brokenRoot)
	setupDevelopmentWorkspace(brokenRoot, brokenRelease)
	rmSync(resolve(brokenRoot, '.ci/pluxel/node_modules'), { recursive: true, force: true })
	expect(lstatSync(resolve(brokenRoot, 'docs/pluxel')).isSymbolicLink()).toBe(true)
	expect(existsSync(resolve(brokenRoot, 'docs/pluxel'))).toBe(false)
	expect(() => setupDevelopmentWorkspace(brokenRoot, gitSource)).toThrow(/source mismatch/)

	const bindings = { 'https://github.com/PluxelJS/pluxel': gitSource.root }
	setupDevelopmentWorkspace(brokenRoot, gitSource, bindings, true)
	expect(realpathSync(resolve(brokenRoot, 'docs/pluxel'))).toBe(resolve(gitSource.root, 'docs'))
	expect(realpathSync(resolve(brokenRoot, '.agents/skills/pluxel-development'))).toBe(
		resolve(gitSource.root, '.agents/skills/pluxel-development'),
	)
	expect(JSON.parse(readFileSync(resolve(brokenRoot, '.pluxel/development.json'), 'utf8'))).toEqual(
		{
			version: 1,
			source: gitSource,
			complete: true,
			checkouts: bindings,
		},
	)
	expect(diagnoseDevelopmentWorkspace(brokenRoot, gitSource)).toEqual([])
})
