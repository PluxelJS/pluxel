import { execFileSync } from 'node:child_process'
import { createDiskFixture } from '@pluxel/test/fixtures'
import { expect, it } from 'vitest'
import { linkPublishedWorkspacePackages } from './_helpers/published-workspace'

// Both loaders must run in the same native Node process, outside Vitest's source module graph.
it('shares the Context kernel across published Core exports loaded by import and require', async () => {
	await using fixture = await createDiskFixture({
		'consumer.mjs': `
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { createCoreContextHost } from '@pluxel/core/host'
const { installRootService, resolveContextService } = createRequire(import.meta.url)('@pluxel/core/internal')

class SharedService {}
const service = new SharedService()
const root = createCoreContextHost({
  services: [installRootService(SharedService, { create: () => service })],
}).createRoot()
try {
  assert.equal(resolveContextService(root, SharedService), service)
} finally {
  await root.effects.dispose()
}
`,
	})
	await linkPublishedWorkspacePackages(fixture.path, ['core'])
	expect(() =>
		execFileSync(process.execPath, ['consumer.mjs'], { cwd: fixture.path }),
	).not.toThrow()
})
