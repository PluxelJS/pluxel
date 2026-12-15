import { readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { createFixture } from 'fs-fixture'
import { expect, it, vi } from 'vitest'
import { writeManifestIssues } from '../src/cli/manifest-issues'

it('validates the combined edits before one replacement and preserves concurrent edits', async () => {
	const raw = '{\r\n  "name": "fixture",\r\n  "author": "keep"\r\n}\r\n'
	await using fixture = await createFixture({ 'package.json': raw })
	const file = resolve(fixture.path, 'package.json')
	const issues = [
		{
			message: 'missing imports',
			edit: { path: ['imports', '#i18n'], value: './.pluxel/i18n/index.js' },
		},
		{ message: 'missing peer', edit: { path: ['peerDependencies', '@pluxel/core'], value: '^1' } },
	]
	const log = vi.fn()
	const input = { file, raw, issues, log }
	const concurrent = raw.replace('keep', 'concurrent')
	await expect(
		writeManifestIssues({
			...input,
			collect: async () => {
				await writeFile(file, concurrent)
				return []
			},
		}),
	).rejects.toThrow('changed during lint')
	expect(await readFile(file, 'utf8')).toBe(concurrent)
	expect(await readdir(fixture.path)).toEqual(['package.json'])
	expect(log).not.toHaveBeenCalled()

	const before = await stat(file)
	await writeManifestIssues({
		...input,
		raw: concurrent,
		collect: async (manifest) => {
			expect(await readFile(file, 'utf8')).toBe(concurrent)
			expect(manifest).toMatchObject({
				author: 'concurrent',
				imports: { '#i18n': './.pluxel/i18n/index.js' },
				peerDependencies: { '@pluxel/core': '^1' },
			})
			return []
		},
	})
	const fixed = await readFile(file, 'utf8')
	expect(fixed.replaceAll('\r\n', '')).not.toContain('\n')
	expect(fixed).toContain('  "author": "concurrent"')
	const after = await stat(file)
	expect(after.ino).not.toBe(before.ino)
	expect(await readdir(fixture.path)).toEqual(['package.json'])
	expect(log).toHaveBeenCalledTimes(2)
})
