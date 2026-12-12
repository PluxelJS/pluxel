import { readdir, utimes, writeFile } from 'node:fs/promises'
import { createDiskFixture } from '@pluxel/test/fixtures'
import { resolve } from 'pathe'
import { describe, expect, it } from 'vitest'
import { createJsonArtifactStore } from '../src/cache/artifact-store'

function hexKey(seed: number): string {
	return seed.toString(16).padEnd(64, '0')
}

describe('JsonArtifactStore', () => {
	it('persists versioned payloads, rejects corrupt or mismatched entries, and prunes oldest entries', async () => {
		await using fixture = await createDiskFixture({})
		const dir = resolve(fixture.path, '.pluxel/plugin-artifacts/sample')
		const store = createJsonArtifactStore<{ value: number }>({ dir, version: 1, keep: 2 })

		const k1 = hexKey(1)
		const k2 = hexKey(2)
		const k3 = hexKey(3)

		expect(await store.read(k1)).toBeUndefined()

		await store.write(k1, { value: 1 })
		expect(await store.read(k1)).toEqual({ value: 1 })

		// Version mismatch returns undefined.
		const v2Store = createJsonArtifactStore<{ value: number }>({ dir, version: 2, keep: 2 })
		expect(await v2Store.read(k1)).toBeUndefined()

		// Corrupt JSON returns undefined without throwing.
		await writeFile(resolve(dir, `${k1.slice(0, 24)}.json`), '{bad-json', 'utf8')
		expect(await store.read(k1)).toBeUndefined()

		// FIFO write-order pruning keeps the 2 most recently written entries and cleans stale .tmp files.
		const staleTmp = resolve(dir, `${k1.slice(0, 24)}.json.tmp-999-stale`)
		const freshTmp = resolve(dir, `${k1.slice(0, 24)}.json.tmp-999-fresh`)
		await writeFile(staleTmp, 'orphan', 'utf8')
		await utimes(staleTmp, new Date(1_000), new Date(1_000))
		await writeFile(freshTmp, 'active', 'utf8')

		await store.write(k1, { value: 10 })
		await utimes(resolve(dir, `${k1.slice(0, 24)}.json`), new Date(1_000), new Date(1_000))
		await store.write(k2, { value: 20 })
		await utimes(resolve(dir, `${k2.slice(0, 24)}.json`), new Date(2_000), new Date(2_000))
		await store.write(k3, { value: 30 })

		const entries = await readdir(dir)
		const remaining = entries.filter((name) => name.endsWith('.json')).sort()
		expect(remaining).toEqual([`${k2.slice(0, 24)}.json`, `${k3.slice(0, 24)}.json`])
		expect(entries).not.toContain(`${k1.slice(0, 24)}.json.tmp-999-stale`)
		expect(entries).toContain(`${k1.slice(0, 24)}.json.tmp-999-fresh`)
		expect(await store.read(k1)).toBeUndefined()
		expect(await store.read(k2)).toEqual({ value: 20 })
		expect(await store.read(k3)).toEqual({ value: 30 })
	})

	it('bypasses reads and writes when PLUXEL_DISABLE_ARTIFACT_CACHE=1', async () => {
		await using fixture = await createDiskFixture({})
		const dir = resolve(fixture.path, '.pluxel/plugin-artifacts/disabled')
		const store = createJsonArtifactStore<{ ok: boolean }>({ dir, version: 1 })
		const key = hexKey(42)

		const previous = process.env.PLUXEL_DISABLE_ARTIFACT_CACHE
		process.env.PLUXEL_DISABLE_ARTIFACT_CACHE = '1'
		try {
			expect(store.disabled).toBe(true)
			await store.write(key, { ok: true })
			expect(await store.read(key)).toBeUndefined()
		} finally {
			if (previous === undefined) delete process.env.PLUXEL_DISABLE_ARTIFACT_CACHE
			else process.env.PLUXEL_DISABLE_ARTIFACT_CACHE = previous
		}
	})
})
