import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { isPathInside, sha256, toPosix, walkFiles } from '../src/internal/fs-utils'
import { isWorkspaceMember } from '../src/workspace/info'

const roots: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), prefix))
	roots.push(dir)
	return dir
}

afterEach(async () => {
	await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('internal fs-utils', () => {
	it('checks path containment including ..-prefixed names inside root', () => {
		expect(isPathInside('/a/b', '/a/b')).toBe(true)
		expect(isPathInside('/a/b', '/a/b/')).toBe(true)
		expect(isPathInside('/a/b', '/a/b/c/d.ts')).toBe(true)
		expect(isPathInside('/a/b', '/a/b/..foo')).toBe(true)
		expect(isPathInside('/a/b', '/a/b/..foo/bar.ts')).toBe(true)
		expect(isPathInside('/a/b', '/a')).toBe(false)
		expect(isPathInside('/a/b', '/a/c')).toBe(false)
		expect(isPathInside('/a/b', '/a/bc')).toBe(false)
		expect(isPathInside('/a/b', '/a/b/../c')).toBe(false)
	})

	it('normalizes slashes and computes sha256 digests', () => {
		expect(toPosix('a\\b\\c.ts')).toBe('a/b/c.ts')
		expect(sha256('hello')).toBe('2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824')
	})

	it('walks files recursively with directory exclusions and fdir-compatible symlink semantics', async () => {
		const root = await makeTempDir('pluxel-walk-files-')
		const outside = await makeTempDir('pluxel-walk-outside-')
		await mkdir(join(root, 'src/nested'), { recursive: true })
		await mkdir(join(root, 'node_modules/pkg'), { recursive: true })
		await mkdir(join(root, 'dist'), { recursive: true })
		await writeFile(join(root, 'src/index.ts'), 'export {}\n')
		await writeFile(join(root, 'src/nested/helper.d.ts'), 'export {}\n')
		await writeFile(join(root, 'node_modules/pkg/index.d.ts'), 'export {}\n')
		await writeFile(join(root, 'dist/out.d.ts'), 'export {}\n')
		await writeFile(join(outside, 'linked.d.ts'), 'export {}\n')
		await symlink(join(outside, 'linked.d.ts'), join(root, 'src/linked.d.ts'))
		await symlink(outside, join(root, 'src/linked-dir'))

		const crawled = await walkFiles(root, {
			excludeDir: (dirName, dirPath) =>
				dirName === 'node_modules' || resolve(dirPath) === resolve(root, 'dist'),
		})
		const found = [...crawled].sort()

		expect(found).toEqual(
			[
				resolve(root, 'src/index.ts'),
				resolve(root, 'src/linked-dir'),
				resolve(root, 'src/linked.d.ts'),
				resolve(root, 'src/nested/helper.d.ts'),
			].sort(),
		)
		expect(await walkFiles(join(root, 'does-not-exist'))).toEqual([])
	})

	it('evaluates workspace membership via picomatch including root and negated globs', async () => {
		const root = await makeTempDir('pluxel-workspace-member-')
		await mkdir(join(root, 'packages/alpha'), { recursive: true })
		await mkdir(join(root, 'plugins/nested/beta'), { recursive: true })
		await mkdir(join(root, 'plugins/ignored'), { recursive: true })
		await writeFile(join(root, 'package.json'), '{"name":"root"}')
		await writeFile(
			join(root, 'pnpm-workspace.yaml'),
			['packages:', '  - .', '  - packages/*', '  - plugins/**', '  - "!plugins/ignored"', ''].join(
				'\n',
			),
		)
		await writeFile(join(root, 'packages/alpha/package.json'), '{"name":"alpha"}')
		await writeFile(join(root, 'plugins/nested/beta/package.json'), '{"name":"beta"}')
		await writeFile(join(root, 'plugins/ignored/package.json'), '{"name":"ignored"}')

		expect(await isWorkspaceMember(root, root)).toBe(true)
		expect(await isWorkspaceMember(root, join(root, 'packages/alpha'))).toBe(true)
		expect(await isWorkspaceMember(root, join(root, 'plugins/nested/beta'))).toBe(true)
		expect(await isWorkspaceMember(root, join(root, 'plugins/ignored'))).toBe(false)
		expect(await isWorkspaceMember(root, join(root, 'packages/missing'))).toBe(false)
	})
})
