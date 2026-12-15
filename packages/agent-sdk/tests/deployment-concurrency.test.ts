import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { readDeploymentFile } from '@pluxel/agent-sdk'

it('publishes only one of the different drafts prepared in separate Node processes', async () => {
	const dir = await mkdtemp(join(tmpdir(), 'pluxel-competing-edits-'))
	const file = join(dir, 'pluxel.yaml')
	const root = fileURLToPath(new URL('..', import.meta.url))
	const fields = ['red', 'green', 'blue', 'orange']
	const program = `
import { once } from 'node:events'
import { readDeploymentFile, patchDeploymentConfig, writeDeploymentFile } from '@pluxel/agent-sdk'
const [file, field] = process.argv.slice(1)
const draft = await patchDeploymentConfig(await readDeploymentFile(file), [
  {node: 'package:fixture::Plugin', set: { [field]: true }},
])
const release = once(process, 'message')
process.send('ready')
await release
process.disconnect()
try { await writeDeploymentFile(draft) }
catch (error) {
  if (error.code !== 'revision_conflict') throw error
  process.exitCode = 2
}`
	try {
		await writeFile(file, '# existing document\nversion: 1\n')
		const writers = fields.map((field) =>
			spawn(process.execPath, ['--input-type=module', '--eval', program, file, field], {
				cwd: root,
				stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
				timeout: 10_000,
			}),
		)
		const exits = writers.map((writer) => once(writer, 'exit'))
		try {
			let ready = 0
			for (const writer of writers) {
				writer.once('message', () => {
					if (++ready === writers.length) for (const waiting of writers) waiting.send('save')
				})
			}
			const results = await Promise.all(exits)
			const codes = results.map(([code]) => code)
			expect(codes.toSorted()).toEqual([0, 2, 2, 2])
			const saved = await readDeploymentFile(file)
			expect(saved.nodesFor('package:fixture::Plugin')[0]?.managedInput).toEqual({
				[fields[codes.indexOf(0)]!]: true,
			})
			expect(saved.text).toContain('# existing document')
			expect(await readdir(dir)).toEqual(['pluxel.yaml'])
		} finally {
			for (const writer of writers) writer.kill()
			await Promise.allSettled(exits)
		}
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})
