import * as nativeFs from 'node:fs'
import { createHash } from 'node:crypto'
import { readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { createDiskFixture } from '@pluxel/test/fixtures'
import { join } from 'node:path'
import { BasePlugin, Plugin, PluginPart, encodePluginNodeAddressBytes } from '@pluxel/core'
import { createCoreTestHost, getCoreTestHostContext } from '../../src/internal-test'
import { requireFs, requireHostDocuments } from '../../src/internal/storage'
import { boundContexts } from '@zenfs/core'
import { caches } from '@zenfs/core/vfs/vcache.js'
import { InMemory, Passthrough, writeFileAtomic } from '../../src/fs'
import { pluginNodePhysicalKey } from '../../src/internal/plugin-address'
import { afterEach, describe, expect, it, vi } from 'vitest'

afterEach(() => vi.restoreAllMocks())

class FilePart extends PluginPart<FileOwner> {
	async readDocument() {
		const directory = await this.ctx.fs()
		return directory.readFile('document', 'utf8')
	}
}

@Plugin()
class FileOwner extends BasePlugin {
	readonly directory = this.ctx.fs
	readonly filesPart = this.parts.use(FilePart)
}

describe('Core-owned filesystem', () => {
	it('stores ordinary Host files and observes every accessed key only while subscribed', async () => {
		await using disk = await createDiskFixture()
		const prefix = disk.path
		await using host = createCoreTestHost({
			zenfs: { mounts: { '/': { backend: Passthrough, fs: nativeFs, prefix } } },
			tinybase: { maxSnapshotBytes: 1 },
		})
		const documents = requireHostDocuments(getCoreTestHostContext(host), 'logging')
		const timers = vi.spyOn(globalThis, 'setInterval')
		const cleared = vi.spyOn(globalThis, 'clearInterval')
		await Promise.all([
			documents.put('plugin-policy/first.json', '{"first":true}'),
			documents.put('plugin-policy/second.json', '{"second":true}'),
		])
		expect(await documents.getText('plugin-policy/first.json')).toBe('{"first":true}')
		expect(timers).not.toHaveBeenCalled()
		const path = join(prefix, 'services/host/logging/plugin-policy')
		expect(await readFile(join(path, 'first.json'), 'utf8')).toBe('{"first":true}')
		const notifications = vi.fn()
		const stop = documents.subscribe!(notifications)
		try {
			await writeFile(join(path, 'first.json'), 'changed first')
			await expect.poll(() => notifications.mock.calls.length).toBeGreaterThan(0)
			expect(await documents.getText('plugin-policy/first.json')).toBe('changed first')
			notifications.mockClear()
			await rm(join(path, 'second.json'))
			await expect.poll(() => notifications.mock.calls.length).toBeGreaterThan(0)
			expect(await documents.getText('plugin-policy/second.json')).toBeUndefined()
		} finally {
			stop()
		}
		for (const { value: timer } of timers.mock.results) expect(cleared).toHaveBeenCalledWith(timer)
	})

	it('checks large idle documents by stat and still detects an overwrite with identical metadata', async () => {
		await using host = createCoreTestHost()
		const fs = requireFs(getCoreTestHostContext(host))
		const directory = await fs.directory('large-doc')
		const documents = fs.documents('large-doc')
		const value = 'a'.repeat(64 * 1024)
		await documents.put('value', value)
		const stableStat = await directory.stat('value')
		const changed = vi.fn()
		const read = vi.spyOn(directory, 'readFile')
		vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance', 'Date'] })
		const stop = documents.subscribe!(changed, { key: 'value' })
		try {
			await vi.advanceTimersByTimeAsync(1_000)
			expect(read).toHaveBeenCalledTimes(1)
			expect(changed).toHaveBeenCalledTimes(0)

			await directory.writeFile('value', 'b' + value.slice(1))
			const metadata = vi.spyOn(directory, 'stat').mockResolvedValue(stableStat)
			await vi.advanceTimersByTimeAsync(800)
			expect(read).toHaveBeenCalledTimes(1)
			expect(changed).toHaveBeenCalledTimes(0)
			// A conditional writer must see the current backing bytes even between observation scans.
			const current = await documents.getText('value')
			expect(current?.[0]).toBe('b')
			await vi.advanceTimersByTimeAsync(500)
			expect(read).toHaveBeenCalledTimes(3)
			expect(changed).toHaveBeenCalledTimes(1)

			metadata.mockRestore()
			await directory.unlink('value')
			await vi.advanceTimersByTimeAsync(250)
			expect(changed).toHaveBeenCalledTimes(2)
			await directory.writeFile('value', value)
			await vi.advanceTimersByTimeAsync(250)
			expect(changed).toHaveBeenCalledTimes(3)
			await documents.put('value', 'c' + value.slice(1))
			await vi.advanceTimersByTimeAsync(250)
			expect(changed).toHaveBeenCalledTimes(3)
		} finally {
			stop()
			vi.useRealTimers()
		}
	})

	it('shares a poll per document and releases key subscriptions independently', async () => {
		await using host = createCoreTestHost()
		const documents = requireFs(getCoreTestHostContext(host)).documents('services/tinybase/nodes')
		await documents.put('first', '1')
		await documents.put('second', '2')
		const timers = vi.spyOn(globalThis, 'setInterval')
		const cleared = vi.spyOn(globalThis, 'clearInterval')
		const first = documents.subscribe!(() => {}, { key: 'first' })
		expect(timers).toHaveBeenCalledTimes(1)
		const namespace = documents.subscribe!(() => {})
		expect(timers).toHaveBeenCalledTimes(2)
		const second = documents.subscribe!(() => {}, { key: 'second' })
		expect(timers).toHaveBeenCalledTimes(2)
		namespace()
		expect(cleared).not.toHaveBeenCalled()
		first()
		expect(cleared).toHaveBeenCalledExactlyOnceWith(timers.mock.results[0]!.value)
		second()
		expect(cleared).toHaveBeenCalledTimes(2)
	})

	it('rejects new document adapters while draining an admitted commit before filesystem closure', async () => {
		await using disk = await createDiskFixture()
		const prefix = disk.path
		let entered!: () => void
		let release!: () => void
		const started = new Promise<void>((resolve) => {
			entered = resolve
		})
		const allowed = new Promise<void>((resolve) => {
			release = resolve
		})
		const native = {
			...nativeFs,
			promises: {
				...nativeFs.promises,
				async rename(from: nativeFs.PathLike, to: nativeFs.PathLike) {
					entered()
					await allowed
					return nativeFs.promises.rename(from, to)
				},
			},
		}
		const host = createCoreTestHost({
			zenfs: { mounts: { '/': { backend: Passthrough, fs: native, prefix } } },
		})
		const documents = requireHostDocuments(getCoreTestHostContext(host), 'config')
		const put = documents.put('config.json', 'complete')
		await started
		let closed = false
		const close = host.dispose().then((): void => {
			closed = true
			return undefined
		})
		try {
			await vi.waitFor(() => {
				expect(closed).toBe(false)
				expect(() => requireHostDocuments(getCoreTestHostContext(host), 'logging')).toThrow(
					'closed',
				)
			})
		} finally {
			release()
			await Promise.all([put, close])
		}
		expect(await readFile(join(prefix, 'services/host/config/config.json'), 'utf8')).toBe(
			'complete',
		)
		expect(() => documents.put('later.json', '')).toThrow('closed')
	})

	it('preserves atomic document errors and enforces its byte limit before replacing files', async () => {
		await using host = createCoreTestHost()
		const fs = requireFs(getCoreTestHostContext(host))
		const documents = fs.documents('bounded', 4)
		await documents.put('value', 'old')
		expect(() => documents.put('value', '文字')).toThrow('4 UTF-8 bytes')
		const directory = await fs.directory('bounded')
		const failure = Object.assign(new Error('replacement failed'), { code: 'EIO' })
		vi.spyOn(directory, 'rename').mockRejectedValueOnce(failure)
		await expect(documents.put('value', 'new')).rejects.toBe(failure)
		expect(await documents.getText('value')).toBe('old')
		const before = await directory.stat('value')
		await directory.writeFile('value', 'oversized')
		await expect(documents.getText('value')).rejects.toThrow('4 UTF-8 bytes')
		// An external replacement may grow the file between stat and readFile.
		vi.spyOn(directory, 'stat').mockResolvedValueOnce(before)
		await expect(documents.getText('value')).rejects.toThrow('4 UTF-8 bytes')
	})

	it('round-trips UTF-8 bytes including the BOM and refuses lossy document conversions', async () => {
		await using disk = await createDiskFixture()
		const config = { mounts: { '/': { backend: Passthrough, fs: nativeFs, prefix: disk.path } } }
		const text = '\uFEFF文字😀\uFFFD\r\n'
		const filename = join(disk.path, 'documents', 'value')
		{
			await using host = createCoreTestHost({ zenfs: config })
			const documents = requireFs(getCoreTestHostContext(host)).documents('documents')
			await documents.put('value', text)
			expect(() => documents.put('value', '\uD800')).toThrow('unpaired')
			expect(await readFile(filename)).toEqual(Buffer.from(text, 'utf8'))
		}
		await using host = createCoreTestHost({ zenfs: config })
		const documents = requireFs(getCoreTestHostContext(host)).documents('documents')
		expect(await documents.getText('value')).toBe(text)

		const truncated = Buffer.from([0xe4, 0xb8])
		await writeFile(filename, truncated)
		await expect(documents.getText('value')).rejects.toThrow('invalid UTF-8 in value')
		expect(await readFile(filename)).toEqual(truncated)
		await writeFile(filename, text)
		expect(await documents.getText('value')).toBe(text)
	})

	it('rejects malformed declarations and requirements instead of applying truthy defaults', async () => {
		for (const config of [
			null,
			{ readOnly: 'false' },
			{ disableAsyncCache: 'false' },
			{ caseFold: 'unicode' },
			{ readonly: true },
			{ mounts: { '/': {} } },
			{ mounts: { '/': { backend: InMemory, readOnly: 'false' } } },
			{ durableMounts: ['/missing'] },
			{ log: {} },
			{ disableAccessChecks: true },
			{ resolveFullWalk: true },
			{ onlySyncOnClose: true },
		])
			expect(() => createCoreTestHost({ zenfs: config } as never)).toThrow(TypeError)
		const host = await createCoreTestHost({ zenfs: { mounts: { '/': { backend: InMemory } } } })
		try {
			const invalidRequirements: readonly unknown[] = [
				true,
				null,
				[],
				{ durabl: true },
				{ writable: 'false' },
			]
			for (const requirement of invalidRequirements)
				await expect(
					requireFs(getCoreTestHostContext(host)).ready(requirement as never),
				).rejects.toThrow(TypeError)
		} finally {
			await host.dispose()
		}
	})

	it('borrows document adapters before IO and single-flights preparation for all callers', async () => {
		await using disk = await createDiskFixture()
		const prefix = join(disk.path, 'data')
		await nativeFs.promises.mkdir(prefix)
		const calls: string[] = []
		const backend = {
			...Passthrough,
			create(options: Parameters<typeof Passthrough.create>[0]) {
				calls.push('open')
				return Passthrough.create(options)
			},
		}
		await using host = createCoreTestHost({
			zenfs: { mounts: { '/': { backend, fs: nativeFs, prefix } } },
		})
		const root = getCoreTestHostContext(host)
		const filesystem = requireFs(root)
		const config = filesystem.documents('host/config')
		const state = filesystem.documents('host/state')
		expect(calls).toEqual([])
		// @ts-expect-error A Core root has no Plugin directory.
		expect(root.fs).toBeUndefined()
		// @ts-expect-error A Core root has no Plugin Store bridge.
		expect(root.tinybase).toBeUndefined()
		expect('fs' in root).toBe(false)
		expect('tinybase' in root).toBe(false)
		await Promise.all([config.getText('missing'), state.getText('missing'), filesystem.ready()])
		expect(calls).toEqual(['open'])
		const first = await filesystem.directory('services/example')
		const second = await filesystem.directory('services/example')
		expect(second).toBe(first)
		await writeFileAtomic(first, 'empty', '')
		expect(await readFile(join(prefix, 'services/example/empty'), 'utf8')).toBe('')
	})

	it('shares a failed preparation without reopening or retrying it', async () => {
		await using disk = await createDiskFixture()
		const failure = Object.assign(new Error('native backend failed'), { code: 'EACCES' })
		let attempts = 0
		const backend = {
			...Passthrough,
			create() {
				attempts++
				throw failure
			},
		}
		const host = createCoreTestHost({
			zenfs: { mounts: { '/': { backend, fs: nativeFs, prefix: disk.path } } },
		})
		const filesystem = requireFs(getCoreTestHostContext(host))
		const documents = filesystem.documents('host/config')
		const outcomes = await Promise.allSettled([
			documents.getText('config.json'),
			filesystem.ready(),
			documents.getText('config.json'),
		])
		expect(outcomes).toEqual(
			Array.from({ length: 3 }, () => ({ status: 'rejected', reason: failure })),
		)
		await expect(filesystem.ready()).rejects.toBe(failure)
		expect(attempts).toBe(1)
		await host.dispose()
		await expect(filesystem.ready()).rejects.toMatchObject({ code: 'EBADF' })
	})

	it('keeps each Host independent and gives Plugins a stable directory through restart', async () => {
		await using first = await createCoreTestHost({
			zenfs: { mounts: { '/': { backend: InMemory } } },
		})
		await using second = await createCoreTestHost({
			zenfs: { mounts: { '/': { backend: InMemory } } },
		})
		const owner = await first.add(FileOwner.nodeAddress())
		const getDirectory = owner.directory
		const directory = await getDirectory()
		await writeFileAtomic(directory, 'document', 'PRESERVE')
		expect(await owner.filesPart.readDocument()).toBe('PRESERVE')
		const other = await second.add(FileOwner.nodeAddress())
		const otherDirectory = await other.directory()
		await expect(otherDirectory.readFile('document')).rejects.toMatchObject({ code: 'ENOENT' })
		await first.remove(FileOwner.nodeAddress())
		const restarted = await first.add(FileOwner.nodeAddress())
		expect(await restarted.directory()).toBe(directory)
		expect(await restarted.filesPart.readDocument()).toBe('PRESERVE')
		expect(await directory.readFile('document', 'utf8')).toBe('PRESERVE')
	})

	it('preserves canonical address bytes and fork identity in portable physical keys', () => {
		const address = FileOwner.nodeAddress()
		const fork = { ...address, variant: 'fork' as const, forkId: 'example' }
		for (const node of [address, fork])
			expect(pluginNodePhysicalKey(node)).toBe(
				createHash('sha256').update(encodePluginNodeAddressBytes(node)).digest('hex'),
			)
		expect(pluginNodePhysicalKey(address)).not.toBe(pluginNodePhysicalKey(fork))
	})

	it('preserves the old document and reports cleanup failure separately when replacement fails', async () => {
		await using host = createCoreTestHost()
		const directory = await requireFs(getCoreTestHostContext(host)).directory('documents')
		await writeFileAtomic(directory, 'document', 'OLD')
		const primary = Object.assign(new Error('replace failed'), { code: 'EIO' })
		const cleanup = Object.assign(new Error('unlink failed'), { code: 'EACCES' })
		const rename = vi.spyOn(directory, 'rename')
		rename.mockRejectedValueOnce(primary)
		await expect(writeFileAtomic(directory, 'document', 'NEW')).rejects.toBe(primary)
		expect(await directory.readFile('document', 'utf8')).toBe('OLD')
		expect(await directory.readdir('.')).toEqual(['document'])

		rename.mockRejectedValueOnce(primary)
		vi.spyOn(directory, 'unlink').mockRejectedValueOnce(cleanup)
		await expect(writeFileAtomic(directory, 'document', 'NEW')).rejects.toMatchObject({
			name: 'AggregateError',
			cause: primary,
			errors: [primary, cleanup],
		})
		expect(await directory.readFile('document', 'utf8')).toBe('OLD')
	})

	it('syncs a native temporary file before rename and its parent after publication', async () => {
		await using disk = await createDiskFixture()
		const events: string[] = []
		const native = {
			...nativeFs,
			promises: {
				...nativeFs.promises,
				async open(...args: Parameters<typeof nativeFs.promises.open>) {
					const handle = await nativeFs.promises.open(...args)
					const sync = handle.sync.bind(handle)
					handle.sync = () => {
						const path = String(args[0])
						events.push(path.includes('.tmp.') ? 'file fsync' : 'directory fsync')
						return sync()
					}
					return handle
				},
				async rename(from: nativeFs.PathLike, to: nativeFs.PathLike) {
					events.push('rename')
					return nativeFs.promises.rename(from, to)
				},
			},
		}
		await using host = createCoreTestHost({
			zenfs: { mounts: { '/': { backend: Passthrough, fs: native, prefix: disk.path } } },
		})
		const directory = await requireFs(getCoreTestHostContext(host)).directory('documents')
		events.length = 0
		await writeFileAtomic(directory, 'document', 'confirmed', { durable: true })
		const expected = ['file fsync', 'rename', 'directory fsync']
		const supported = process.platform === 'win32' ? [expected.slice(0, 2), expected] : [expected]
		expect(supported).toContainEqual(events)
		expect(await readFile(join(disk.path, 'documents/document'), 'utf8')).toBe('confirmed')
	})

	it('requires durability honestly and rejects writes on a readonly native backend', async () => {
		const memory = await createCoreTestHost({ zenfs: { mounts: { '/': { backend: InMemory } } } })
		try {
			await expect(
				requireFs(getCoreTestHostContext(memory)).ready({ durable: true }),
			).rejects.toMatchObject({
				code: 'ENOTSUP',
			})
		} finally {
			await memory.dispose()
		}
		await using disk = await createDiskFixture()
		const prefix = disk.path
		const config = { mounts: { '/': { backend: Passthrough, fs: nativeFs, prefix } } } as const
		const writable = await createCoreTestHost({ zenfs: config })
		await requireFs(getCoreTestHostContext(writable))
			.documents('host/config')
			.put('settings.json', 'OLD')
		await writable.dispose()
		const readonly = await createCoreTestHost({
			zenfs: { ...config, readOnly: true },
		})
		try {
			const documents = requireFs(getCoreTestHostContext(readonly)).documents('host/config')
			expect(await documents.getText('settings.json')).toBe('OLD')
			await expect(documents.put('settings.json', '')).rejects.toMatchObject({ code: 'EROFS' })
			expect(
				await requireFs(getCoreTestHostContext(readonly)).documents('missing').getText('absent'),
			).toBeUndefined()
			expect(await readdir(prefix)).toEqual(['host'])
		} finally {
			await readonly.dispose()
		}
	})

	it('flushes runtime work before final disposal and rejects further use of borrowed directories', async () => {
		await using disk = await createDiskFixture()
		const prefix = disk.path
		const host = createCoreTestHost({
			zenfs: { mounts: { '/': { backend: Passthrough, fs: nativeFs, prefix } } },
		})
		const root = getCoreTestHostContext(host)
		const filesystem = requireFs(root)
		const directory = await filesystem.directory('services/final')
		root.effects.defer(() => writeFileAtomic(directory, 'last', 'FINAL'))
		await host.dispose()
		expect(await readFile(join(prefix, 'services/final/last'), 'utf8')).toBe('FINAL')
		await expect(directory.readFile('last')).rejects.toMatchObject({ code: 'EBADF' })
		await expect(filesystem.directory('other')).rejects.toMatchObject({ code: 'EBADF' })
	})
	it('releases owned contexts, handles and caches after repeated Host creation', async () => {
		const before = { contexts: boundContexts.size, caches: caches.size }
		for (let index = 0; index < 10; index++) {
			const host = await createCoreTestHost({ zenfs: { mounts: { '/': { backend: InMemory } } } })
			const directory = await requireFs(getCoreTestHostContext(host)).directory('services/owned')
			const handle = await directory.open('pending', 'w+')
			await handle.writeFile(`pending-${index}`)
			await host.dispose()
			await expect(handle.readFile()).rejects.toMatchObject({ code: 'EBADF' })
		}
		expect({ contexts: boundContexts.size, caches: caches.size }).toEqual(before)
	})
})
