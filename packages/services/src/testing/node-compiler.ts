import type { Context } from '@pluxel/core'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveOptionalNodeModuleHost } from '../internal'

/** @internal The test host owns this attachment and disposes it after its runtime stops. */
export async function attachTestNodeCompiler(ctx: Context): Promise<AsyncDisposable | undefined> {
	const service = resolveOptionalNodeModuleHost(ctx)
	if (!service || service.hasArtifactConfiguration) return undefined
	await using resources = new AsyncDisposableStack()
	const cacheDir = await mkdtemp(join(tmpdir(), 'pluxel-test-node-'))
	resources.defer(() => rm(cacheDir, { recursive: true, force: true }))
	const { attachNodeArtifactCompiler } = await import('@pluxel/services/node/vite')
	const compiler = attachNodeArtifactCompiler(ctx, { cacheDir, watch: false })
	resources.defer(() => compiler.dispose())
	return resources.move()
}
