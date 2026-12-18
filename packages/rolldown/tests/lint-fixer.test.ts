import { readFile, readdir, stat, writeFile, chmod } from 'node:fs/promises'
import { join } from 'node:path'
import { createDiskFixture } from '@pluxel/test/fixtures'
import { expect, it, vi } from 'vitest'
import { writeCheckedFile } from '../src/cli/write-checked-file.ts'
import { lintWorkspace } from '../src/lint/package.ts'
import { lintRules } from '../src/lint/rule-set.ts'

const manifest = JSON.stringify({ name: 'test-app', dependencies: { '@pluxel/host': '*' } })

it.each([
	['syntax error', 'const invalid = ;', 'Invalid lint fix, file unchanged'],
	['cycle', 'logger.error(other)', 'did not converge'],
])('keeps the original file when a fix produces a %s', async (_, candidate, error) => {
	const original = 'logger.error(err)'
	await using tree = await createDiskFixture({ 'package.json': manifest, 'main.ts': original })
	using faultyRule = vi
		.spyOn(lintRules['log-no-rendered-error'], 'create')
		.mockImplementation((context) => ({
			Program(node) {
				context.report({
					node,
					messageId: 'invalid',
					edits: [
						{
							start: 0,
							end: context.code.length,
							text: context.code === original ? candidate : original,
						},
					],
				})
			},
		}))
	const log = vi.fn()
	await expect(lintWorkspace(tree.path, true, log)).rejects.toThrow(error)
	expect(faultyRule).toHaveBeenCalled()
	expect(await readFile(join(tree.path, 'main.ts'), 'utf8')).toBe(original)
	expect(log).not.toHaveBeenCalledWith(expect.stringContaining('Fixed'))
})

it('checks the original revision before replacement and preserves permissions', async () => {
	await using tree = await createDiskFixture({ 'main.ts': 'original' })
	const file = join(tree.path, 'main.ts')
	await writeFile(file, 'concurrent edit')
	await expect(writeCheckedFile(file, 'original', 'lint edit')).rejects.toThrow(
		'changed during lint',
	)
	expect(await readFile(file, 'utf8')).toBe('concurrent edit')
	expect(await readdir(tree.path)).toEqual(['main.ts'])
	await chmod(file, 0o750)
	const before = await stat(file)
	await writeCheckedFile(file, 'concurrent edit', 'lint edit')
	expect(await readFile(file, 'utf8')).toBe('lint edit')
	const after = await stat(file)
	expect(after.mode).toBe(before.mode)
})
