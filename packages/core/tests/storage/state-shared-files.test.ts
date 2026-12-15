import * as nativeFs from 'node:fs'
import { readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createDiskFixture } from '@pluxel/test/fixtures'
import { join } from 'node:path'
import { BasePlugin, Plugin, type PluginConstructor } from '@pluxel/core'
import { createStore, type Store } from '@pluxel/core/store'
import * as v from 'valibot'
import { expect, it, vi } from 'vitest'
import { createCoreTestHost, getCoreTestHostContext } from '../../src/internal-test'
import { Passthrough } from '../../src/fs'
import { pluginNodePhysicalKey } from '../../src/internal/plugin-address'
import { requireFs, requireStateHost } from '../../src/internal/storage'

@Plugin()
class SharedState extends BasePlugin {
	readonly state = this.ctx.state
	store!: Store<{ title: string; items?: { name: string }[] }>
	protected override async init() {
		this.store = await this.state.open<{ title: string; items?: { name: string }[] }>({
			title: 'initial',
		})
	}
}

@Plugin()
class SchemaState extends BasePlugin {
	readonly state = this.ctx.state
	store!: Store<{ title: string }>
	protected override async init() {
		this.store = await this.state.open(
			{ title: 'initial' },
			{
				schema: v.object({ title: v.string() }),
			},
		)
	}
}

function fixture(prefix: string, plugin: PluginConstructor = SharedState) {
	return {
		zenfs: { mounts: { '/': { backend: Passthrough, fs: nativeFs, prefix } } },
		file: join(
			prefix,
			'services/state/nodes',
			`${pluginNodePhysicalKey(plugin.nodeAddress())}.json`,
		),
	}
}

it('reloads a shared file into the same native Store and its derived Store without writing it back', async () => {
	await using temporary = await createDiskFixture()
	const { zenfs, file } = fixture(temporary.path)
	await using writer = createCoreTestHost({ zenfs })
	const source = await writer.add(SharedState.nodeAddress())
	await source.state.flush()
	await using reader = createCoreTestHost({ zenfs })
	const target = await reader.add(SharedState.nodeAddress())
	const store = target.store
	const projection = createStore(() => store.state.items?.[0]?.name)
	const observed: unknown[] = []
	const subscription = projection.subscribe((value) => observed.push(value))
	try {
		source.store.setState((previous) => ({ ...previous, items: [{ name: 'shared' }] }))
		await source.state.flush()
		const saved = await stat(file)
		await expect.poll(() => observed).toEqual(['shared'])
		expect(target.store).toBe(store)
		await target.state.flush()
		const afterLoad = await stat(file)
		expect(afterLoad.ino).toBe(saved.ino)
		// A second writer can save sequentially; this deliberately makes no concurrent-write guarantee.
		target.store.setState((previous) => ({ ...previous, title: 'from second host' }))
		await target.state.flush()
		await expect.poll(() => source.store.state.title).toBe('from second host')
	} finally {
		subscription.unsubscribe()
	}
})

it('validates an external snapshot against the live native schema before notifying listeners', async () => {
	await using temporary = await createDiskFixture()
	const { zenfs, file } = fixture(temporary.path, SchemaState)
	await using host = createCoreTestHost({ zenfs })
	const owner = await host.add(SchemaState.nodeAddress())
	await owner.state.flush()
	const runtime = requireStateHost(getCoreTestHostContext(host))
	const changes: unknown[] = []
	const listener = owner.store.subscribe(({ title }) => changes.push(title))
	try {
		const snapshot = JSON.parse(await readFile(file, 'utf8'))
		snapshot.state.title = 42
		await writeFile(file, JSON.stringify(snapshot))
		await expect
			.poll(() => runtime.status().some((status) => status.error !== undefined))
			.toBe(true)
		expect(owner.store.state.title).toBe('initial')
		expect(changes).toEqual([])
		snapshot.state.title = 'valid'
		await writeFile(file, JSON.stringify(snapshot))
		await expect.poll(() => changes).toEqual(['valid'])
		await rm(file)
		expect(owner.store.state.title).toBe('valid')
		await owner.state.flush()
		await expect(stat(file)).rejects.toMatchObject({ code: 'ENOENT' })
	} finally {
		listener.unsubscribe()
	}
})

it('clears a transient read error when the same file becomes readable again', async () => {
	await using temporary = await createDiskFixture()
	const { zenfs } = fixture(temporary.path)
	await using host = createCoreTestHost({ zenfs })
	const owner = await host.add(SharedState.nodeAddress())
	await owner.state.flush()
	const ctx = getCoreTestHostContext(host)
	const runtime = requireStateHost(ctx)
	const fs = await requireFs(ctx).directory('services/state/nodes')
	const read = vi.spyOn(fs, 'readFile').mockRejectedValueOnce(new Error('temporarily unavailable'))
	try {
		await expect
			.poll(() => runtime.status().some((status) => status.error !== undefined))
			.toBe(true)
		await expect
			.poll(() => runtime.status().every((status) => status.error === undefined))
			.toBe(true)
		expect(owner.store.state.title).toBe('initial')
	} finally {
		read.mockRestore()
	}
})

it('keeps saving local changes after an observer throws during external loading', async () => {
	await using temporary = await createDiskFixture()
	const { zenfs, file } = fixture(temporary.path)
	await using host = createCoreTestHost({ zenfs })
	const owner = await host.add(SharedState.nodeAddress())
	await owner.state.flush()
	const runtime = requireStateHost(getCoreTestHostContext(host))
	const observerError = new Error('consumer failed')
	const listener = owner.store.subscribe(() => {
		throw observerError
	})
	const snapshot = JSON.parse(await readFile(file, 'utf8'))
	snapshot.state.title = 'external'
	try {
		await writeFile(`${file}.next`, JSON.stringify(snapshot))
		await rename(`${file}.next`, file)
		await expect.poll(() => runtime.status()[0]?.error).toBe(observerError)
		expect(owner.store.state.title).toBe('external')
	} finally {
		listener.unsubscribe()
	}
	owner.store.setState((previous) => ({ ...previous, title: 'initial' }))
	await owner.state.flush()
	const saved = JSON.parse(await readFile(file, 'utf8'))
	expect(saved.state.title).toBe('initial')
})

it('observes native writes from another process and reports malformed updates without replacing them', async () => {
	await using temporary = await createDiskFixture()
	const { zenfs, file } = fixture(temporary.path)
	await using host = createCoreTestHost({ zenfs })
	const owner = await host.add(SharedState.nodeAddress())
	await owner.state.flush()
	await promisify(execFile)(process.execPath, [
		'--input-type=module',
		'-e',
		`
import {readFile,writeFile} from 'node:fs/promises';
const path = process.argv[1];
const snapshot = JSON.parse(await readFile(path, 'utf8'));
snapshot.state.title = 'external process';
await writeFile(path, JSON.stringify(snapshot));
`,
		file,
	])
	await expect.poll(() => owner.store.state.title).toBe('external process')
	const good = await readFile(file, 'utf8')
	await writeFile(file, 'invalid external content')
	const runtime = requireStateHost(getCoreTestHostContext(host))
	await expect.poll(() => runtime.status().some((state) => state.error !== undefined)).toBe(true)
	expect(owner.store.state.title).toBe('external process')
	expect(await readFile(file, 'utf8')).toBe('invalid external content')
	const repaired = JSON.parse(good)
	repaired.state.title = 'repaired'
	await writeFile(file, JSON.stringify(repaired))
	await expect.poll(() => owner.store.state.title).toBe('repaired')
	expect(runtime.status().every((state) => state.error === undefined)).toBe(true)
	await owner.state.flush()
	expect(await readFile(file, 'utf8')).toBe(JSON.stringify(repaired))
})
