import * as nativeFs from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { createDiskFixture } from '@pluxel/test/fixtures'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { BasePlugin, Plugin } from '@pluxel/core'
import type { Store } from '@pluxel/core/store'
import { describe, expect, it } from 'vitest'
import { Passthrough } from '../../src/fs'
import { pluginNodePhysicalKey } from '../../src/internal/plugin-address'
import { createCoreTestHost, getCoreTestHostContext } from '../../src/internal-test'
import { requireStateHost } from '../../src/internal/storage'
import type { StoreWriter } from '../../src/state/writer'

@Plugin()
class RecoverOwner extends BasePlugin {
	readonly state = this.ctx.state
	store!: Store<Record<string, string>>
	protected override async init(): Promise<void> {
		this.store = await this.state.open<Record<string, string>>({})
	}
}

function backing(prefix: string) {
	let beforeWrite: (() => Promise<void>) | undefined
	let writes = 0
	const native = {
		...nativeFs,
		promises: {
			...nativeFs.promises,
			async rename(...args: Parameters<typeof nativeFs.promises.rename>) {
				if (String(args[1]).includes('/state/nodes/')) {
					writes++
					await beforeWrite?.()
				}
				return nativeFs.promises.rename(...args)
			},
		},
	}
	return {
		prefix,
		native,
		file: join(
			prefix,
			'services/state/nodes',
			`${pluginNodePhysicalKey(RecoverOwner.nodeAddress())}.json`,
		),
		intercept: (operation?: () => Promise<void>) => {
			beforeWrite = operation
		},
		writes: () => writes,
	}
}

describe('State retained writer recovery', () => {
	it('single-flights retry, blocks replacement until confirmation, and prevents retired recovery writes', async () => {
		await using temporary = await createDiskFixture()
		const disk = backing(temporary.path)
		await using host = await createCoreTestHost({
			zenfs: { mounts: { '/': { backend: Passthrough, fs: disk.native, prefix: disk.prefix } } },
		})
		const manager = requireStateHost(getCoreTestHostContext(host))
		const owner = await host.add(RecoverOwner.nodeAddress())
		await owner.state.flush()
		const savedWrites = disk.writes()
		disk.intercept(async () => {
			throw new Error('write rejected')
		})
		owner.store.setState((previous) => ({ ...previous, candidate: 'retained' }))
		await expect(owner.state.flush()).rejects.toMatchObject({ code: 'SAVE_FAILED' })
		await expect(manager.recover(RecoverOwner.nodeAddress(), 'retry')).rejects.toMatchObject({
			code: 'WRITER_BLOCKED',
		})
		await host.commitExpectFail((change) => change.remove(RecoverOwner.nodeAddress()))
		expect(host.isRunning(RecoverOwner.nodeAddress())).toBe(false)
		await host.commitExpectFail((change) => change.add(RecoverOwner.nodeAddress()))
		await expect(manager.recover(RecoverOwner.nodeAddress(), 'retry')).rejects.toThrow(
			'write rejected',
		)
		expect(manager.status()).toMatchObject([{ phase: 'faulted', outcome: 'unknown' }])
		const entered = Promise.withResolvers<void>()
		const release = Promise.withResolvers<void>()
		disk.intercept(async () => {
			entered.resolve()
			await release.promise
		})
		const first = manager.recover(RecoverOwner.nodeAddress(), 'retry')
		const second = manager.recover(RecoverOwner.nodeAddress(), 'retry')
		try {
			await entered.promise
			expect(disk.writes()).toBe(savedWrites + 3)
			await expect(manager.recover(RecoverOwner.nodeAddress(), 'discard')).rejects.toMatchObject({
				code: 'WRITER_BLOCKED',
			})
			await host.commitExpectFail((change) => change.add(RecoverOwner.nodeAddress()))
		} finally {
			release.resolve()
		}
		await Promise.all([first, second])
		expect(manager.status()).toEqual([])
		disk.intercept()
		const replacement = await host.add(RecoverOwner.nodeAddress())
		expect(replacement.store.state.candidate).toBe('retained')
		replacement.store.setState((previous) => ({ ...previous, candidate: 'replacement confirmed' }))
		await replacement.state.flush()
		const confirmedWrites = disk.writes()
		await expect((owner.state as StoreWriter).recover('retry')).rejects.toMatchObject({
			code: 'CLOSED',
		})
		expect(disk.writes()).toBe(confirmedWrites)
		expect(JSON.parse(await readFile(disk.file, 'utf8')).state.candidate).toBe(
			'replacement confirmed',
		)
	})

	it('discard validates the actual backing and releases ownership without saving the failed candidate', async () => {
		await using temporary = await createDiskFixture()
		const disk = backing(temporary.path)
		await using host = await createCoreTestHost({
			zenfs: { mounts: { '/': { backend: Passthrough, fs: disk.native, prefix: disk.prefix } } },
		})
		const manager = requireStateHost(getCoreTestHostContext(host))
		const owner = await host.add(RecoverOwner.nodeAddress())
		owner.store.setState((previous) => ({ ...previous, value: 'confirmed' }))
		await owner.state.flush()
		const confirmed = await readFile(disk.file, 'utf8')
		disk.intercept(async () => {
			throw new Error('write rejected')
		})
		owner.store.setState((previous) => ({ ...previous, value: 'unconfirmed' }))
		await expect(owner.state.flush()).rejects.toMatchObject({ code: 'SAVE_FAILED' })
		await host.commitExpectFail((change) => change.remove(RecoverOwner.nodeAddress()))
		const failedWrites = disk.writes()
		await writeFile(disk.file, '{broken')
		await expect(manager.recover(RecoverOwner.nodeAddress(), 'discard')).rejects.toMatchObject({
			code: 'SNAPSHOT_INVALID',
		})
		await host.commitExpectFail((change) => change.add(RecoverOwner.nodeAddress()))
		expect(await readFile(disk.file, 'utf8')).toBe('{broken')
		await writeFile(disk.file, confirmed)
		await manager.recover(RecoverOwner.nodeAddress(), 'discard')
		expect(disk.writes()).toBe(failedWrites)
		disk.intercept()
		const replacement = await host.add(RecoverOwner.nodeAddress())
		expect(replacement.store.state.value).toBe('confirmed')
		await replacement.state.flush()
	})

	it('drains the previous save during close after rejecting an invalid change', async () => {
		await using temporary = await createDiskFixture()
		const disk = backing(temporary.path)
		const host = createCoreTestHost({
			zenfs: { mounts: { '/': { backend: Passthrough, fs: disk.native, prefix: disk.prefix } } },
			state: { maxSnapshotBytes: 1024 },
		})
		const entered = Promise.withResolvers<void>()
		const release = Promise.withResolvers<void>()
		let disposal: Promise<void> | undefined
		try {
			const owner = await host.add(RecoverOwner.nodeAddress())
			await owner.state.flush()
			const savedWrites = disk.writes()
			disk.intercept(async () => {
				entered.resolve()
				await release.promise
			})
			owner.store.setState(() => ({ progress: 'in flight' }))
			await entered.promise
			expect(() => owner.store.setState(() => ({ oversized: 'x'.repeat(2048) }))).toThrow(
				expect.objectContaining({ code: 'BUDGET_EXCEEDED' }),
			)
			expect(() => owner.store.setState(() => ({ invalid: undefined }) as never)).toThrow(
				expect.objectContaining({ code: 'INVALID_VALUE' }),
			)
			let settled = false
			disposal = (async () => {
				await host.dispose()
				settled = true
			})()
			await setImmediate()
			expect(settled).toBe(false)
			release.resolve()
			await disposal
			expect(disk.writes()).toBe(savedWrites + 1)
			expect(JSON.parse(await readFile(disk.file, 'utf8')).state).toEqual({ progress: 'in flight' })
		} finally {
			release.resolve()
			await (disposal ?? host.dispose())
		}
	})
})
