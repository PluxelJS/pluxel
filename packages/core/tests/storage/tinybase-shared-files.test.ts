import * as nativeFs from 'node:fs'
import { readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createDiskFixture } from '@pluxel/test/fixtures'
import { join } from 'node:path'
import { BasePlugin, Plugin, type PluginConstructor } from '@pluxel/core'
import { createStore, type Store } from 'tinybase'
import { createQueries } from 'tinybase/queries'
import { expect, it, vi } from 'vitest'
import { createCoreTestHost, getCoreTestHostContext } from '../../src/internal-test'
import { Passthrough } from '../../src/fs'
import { pluginNodePhysicalKey } from '../../src/internal/plugin-address'
import { requireFs, requireTinyBaseHost } from '../../src/internal/storage'

@Plugin()
class SharedState extends BasePlugin {
	readonly state = this.ctx.tinybase
	store!: Store
	protected override async init() {
		this.store = await this.state.open(createStore().setValues({ title: 'initial' }))
	}
}

@Plugin()
class SchemaState extends BasePlugin {
	readonly state = this.ctx.tinybase
	store!: Store
	protected override async init() {
		this.store = await this.state.open(
			createStore()
				.setValuesSchema({ title: { type: 'string' } })
				.setValue('title', 'initial'),
		)
	}
}

function fixture(prefix: string, plugin: PluginConstructor = SharedState) {
	return {
		zenfs: { mounts: { '/': { backend: Passthrough, fs: nativeFs, prefix } } },
		file: join(
			prefix,
			'services/tinybase/nodes',
			`${pluginNodePhysicalKey(plugin.nodeAddress())}.json`,
		),
	}
}

it('reloads a shared file into the same native Store and Queries without writing it back', async () => {
	await using temporary = await createDiskFixture()
	const { zenfs, file } = fixture(temporary.path)
	await using writer = createCoreTestHost({ zenfs })
	const source = await writer.add(SharedState.nodeAddress())
	await source.state.flush()
	await using reader = createCoreTestHost({ zenfs })
	const target = await reader.add(SharedState.nodeAddress())
	const store = target.store
	const queries = createQueries(store).setQueryDefinition('items', 'items', ({ select }) =>
		select('name'),
	)
	try {
		source.store.setRow('items', 'first', { name: 'shared' })
		await source.state.flush()
		const saved = await stat(file)
		await expect.poll(() => queries.getResultCell('items', 'first', 'name')).toBe('shared')
		expect(target.store).toBe(store)
		await target.state.flush()
		const afterLoad = await stat(file)
		expect(afterLoad.ino).toBe(saved.ino)
		// A second writer can save sequentially; this deliberately makes no concurrent-write guarantee.
		target.store.setValue('title', 'from second host')
		await target.state.flush()
		await expect.poll(() => source.store.getValue('title')).toBe('from second host')
	} finally {
		queries.destroy()
	}
})

it('validates an external snapshot against the live native schema before notifying listeners', async () => {
	await using temporary = await createDiskFixture()
	const { zenfs, file } = fixture(temporary.path, SchemaState)
	await using host = createCoreTestHost({ zenfs })
	const owner = await host.add(SchemaState.nodeAddress())
	await owner.state.flush()
	const runtime = requireTinyBaseHost(getCoreTestHostContext(host))
	const changes: unknown[] = []
	const listener = owner.store.addValueListener('title', () =>
		changes.push(owner.store.getValue('title')),
	)
	try {
		const snapshot = JSON.parse(await readFile(file, 'utf8'))
		snapshot.content[1].title = 42
		await writeFile(file, JSON.stringify(snapshot))
		await expect
			.poll(() => runtime.status().some((status) => status.error !== undefined))
			.toBe(true)
		expect(owner.store.getValue('title')).toBe('initial')
		expect(changes).toEqual([])
		snapshot.content[1].title = 'valid'
		await writeFile(file, JSON.stringify(snapshot))
		await expect.poll(() => changes).toEqual(['valid'])
		await rm(file)
		await expect.poll(() => owner.store.hasValue('title')).toBe(false)
		await owner.state.flush()
		await expect(stat(file)).rejects.toMatchObject({ code: 'ENOENT' })
	} finally {
		owner.store.delListener(listener)
	}
})

it('clears a transient read error when the same file becomes readable again', async () => {
	await using temporary = await createDiskFixture()
	const { zenfs } = fixture(temporary.path)
	await using host = createCoreTestHost({ zenfs })
	const owner = await host.add(SharedState.nodeAddress())
	await owner.state.flush()
	const ctx = getCoreTestHostContext(host)
	const runtime = requireTinyBaseHost(ctx)
	const fs = await requireFs(ctx).directory('services/tinybase/nodes')
	const read = vi.spyOn(fs, 'readFile').mockRejectedValueOnce(new Error('temporarily unavailable'))
	try {
		await expect
			.poll(() => runtime.status().some((status) => status.error !== undefined))
			.toBe(true)
		await expect
			.poll(() => runtime.status().every((status) => status.error === undefined))
			.toBe(true)
		expect(owner.store.getValue('title')).toBe('initial')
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
	const runtime = requireTinyBaseHost(getCoreTestHostContext(host))
	const observerError = new Error('consumer failed')
	const listener = owner.store.addValueListener('title', () => {
		throw observerError
	})
	const snapshot = JSON.parse(await readFile(file, 'utf8'))
	snapshot.content[1].title = 'external'
	try {
		await writeFile(`${file}.next`, JSON.stringify(snapshot))
		await rename(`${file}.next`, file)
		await expect.poll(() => runtime.status()[0]?.error).toBe(observerError)
		expect(owner.store.getValue('title')).toBe('external')
	} finally {
		owner.store.delListener(listener)
	}
	owner.store.setValue('title', 'initial')
	await owner.state.flush()
	const saved = JSON.parse(await readFile(file, 'utf8'))
	expect(saved.content[1].title).toBe('initial')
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
snapshot.content[1].title = 'external process';
await writeFile(path, JSON.stringify(snapshot));
`,
		file,
	])
	await expect.poll(() => owner.store.getValue('title')).toBe('external process')
	const good = await readFile(file, 'utf8')
	await writeFile(file, 'invalid external content')
	const runtime = requireTinyBaseHost(getCoreTestHostContext(host))
	await expect.poll(() => runtime.status().some((state) => state.error !== undefined)).toBe(true)
	expect(owner.store.getValue('title')).toBe('external process')
	expect(await readFile(file, 'utf8')).toBe('invalid external content')
	const repaired = JSON.parse(good)
	repaired.content[1].title = 'repaired'
	await writeFile(file, JSON.stringify(repaired))
	await expect.poll(() => owner.store.getValue('title')).toBe('repaired')
	expect(runtime.status().every((state) => state.error === undefined)).toBe(true)
	await owner.state.flush()
	expect(await readFile(file, 'utf8')).toBe(JSON.stringify(repaired))
})
