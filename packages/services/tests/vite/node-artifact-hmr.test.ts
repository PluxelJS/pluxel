import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'

it('applies paused source, catalog and worker edits before the next Agent script', async () => {
	const result = await promisify(execFile)(
		process.execPath,
		[fileURLToPath(new URL('./node-artifact-hmr.smoke.mjs', import.meta.url))],
		{ timeout: 85_000 },
	)
	expect(result.stdout).toContain('NODE_ARTIFACT_HMR_OK')
}, 90_000)
