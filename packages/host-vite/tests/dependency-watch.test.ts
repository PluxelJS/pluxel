import { readFile, rename, rm, writeFile } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { createDiskFixture } from '@pluxel/test/fixtures'
import { expect, it, vi } from 'vitest'
import { createHostDependencyWatch } from '../src/dependency-watch'

it('does no idle filesystem reads by default and releases observers during continuing writes', async () => {
	const result = await promisify(execFile)(
		process.execPath,
		[fileURLToPath(new URL('./watch-policy.smoke.mjs', import.meta.url))],
		{
			timeout: 10000,
			env: { ...process.env, CHOKIDAR_USEPOLLING: undefined, CHOKIDAR_INTERVAL: undefined },
		},
	)
	expect(result.stdout).toContain('WATCH_POLICY_EVIDENCE=')
})

it.each([
	[undefined, undefined],
	['false', undefined],
	['0', '50'],
	['true', '20'],
	['1', '100'],
] as const)(
	'observes immediate same-size repairs with CHOKIDAR_USEPOLLING=%s and CHOKIDAR_INTERVAL=%s',
	async (polling, interval) => {
		await using fixture = await createDiskFixture({ 'app.mjs': 'before' })
		const file = resolve(fixture.path, 'app.mjs')
		// Keep every save at six bytes. Truncating first can expose an empty file to polling.
		const overwrite = (value: string) => writeFile(file, value, { flag: 'r+' })
		const bytes: string[] = []
		const errors: unknown[] = []
		const watcher = createHostDependencyWatch({
			async onChange(path) {
				const input = await readFile(path, 'utf8')
				bytes.push(input)
				if (input === 'broken') await overwrite('repair')
				if (input === 'repair') await overwrite('stable')
			},
			onError: (error) => errors.push(error),
		})
		vi.stubEnv('CHOKIDAR_USEPOLLING', polling)
		vi.stubEnv('CHOKIDAR_INTERVAL', interval)
		try {
			await watcher.replace([file])
			expect(watcher.covers(file)).toBe(true)
			await overwrite('broken')
			await vi.waitFor(() => expect(bytes).toEqual(['broken', 'repair', 'stable']))
			expect(errors).toEqual([])
		} finally {
			await watcher.close()
			vi.unstubAllEnvs()
		}
		await new Promise<void>((resolveClosed) => setImmediate(resolveClosed))
	},
)

it.each([undefined, 'true'] as const)(
	'tracks atomic replacement, deletion and recreation with CHOKIDAR_USEPOLLING=%s',
	async (polling) => {
		await using fixture = await createDiskFixture({ 'app.mjs': 'initial' })
		const file = resolve(fixture.path, 'app.mjs')
		const events: string[] = []
		const errors: unknown[] = []
		const watcher = createHostDependencyWatch({
			async onChange(path, type) {
				events.push(type === 'delete' ? type : type + ':' + (await readFile(path, 'utf8')))
			},
			onError: (error) => errors.push(error),
		})
		vi.stubEnv('CHOKIDAR_USEPOLLING', polling)
		vi.stubEnv('CHOKIDAR_INTERVAL', '30')
		try {
			await watcher.replace([file])
			await writeFile(file + '.tmp', 'changed')
			await rename(file + '.tmp', file)
			await vi.waitFor(() => expect(events).toEqual(['update:changed']))
			await rm(file)
			await vi.waitFor(() => expect(events).toEqual(['update:changed', 'delete']))
			await writeFile(file, 'restored')
			await vi.waitFor(() =>
				expect(events).toEqual(['update:changed', 'delete', 'create:restored']),
			)
			expect(errors).toEqual([])
		} finally {
			vi.unstubAllEnvs()
			await watcher.close()
		}
	},
)

it.each(['resolve', 'reject'] as const)(
	'closes the file observer and drains an already accepted callback that will %s',
	async (outcome) => {
		await using fixture = await createDiskFixture({ 'app.mjs': 'initial' })
		const file = resolve(fixture.path, 'app.mjs')
		const started = Promise.withResolvers<void>()
		const release = Promise.withResolvers<void>()
		const failure = new Error('ACCEPTED_CALLBACK_FAILED')
		const errors: unknown[] = []
		let calls = 0
		const watcher = createHostDependencyWatch({
			async onChange() {
				calls++
				started.resolve()
				await release.promise
				if (outcome === 'reject') throw failure
			},
			onError: (error) => errors.push(error),
		})
		try {
			await watcher.replace([file])
			await writeFile(file, 'broken')
			await started.promise
			const closing = watcher.close()
			expect(watcher.close()).toBe(closing)
			let closed = false
			void closing.then(
				(): void => {
					closed = true
					return undefined
				},
				(): void => {
					closed = true
					return undefined
				},
			)
			await new Promise<void>((resolveClosed) => setImmediate(resolveClosed))
			expect(closed).toBe(false)
			await writeFile(file, 'after-close')
			release.resolve()
			const results = await Promise.allSettled([closing])
			const failures = results.flatMap((result) =>
				result.status === 'rejected' ? [result.reason] : [],
			)
			const expectedFailure = expect.objectContaining({ cause: failure, errors: [failure] })
			expect(failures).toEqual(outcome === 'reject' ? [expectedFailure] : [])
			expect(errors).toEqual(outcome === 'reject' ? [failure] : [])
			expect(calls).toBe(1)
		} finally {
			release.resolve()
			await Promise.allSettled([watcher.close()])
		}
	},
)

it.each([
	['CHOKIDAR_USEPOLLING', 'yes'],
	['CHOKIDAR_USEPOLLING', ''],
	['CHOKIDAR_INTERVAL', '0'],
	['CHOKIDAR_INTERVAL', '-1'],
	['CHOKIDAR_INTERVAL', '1.5'],
	['CHOKIDAR_INTERVAL', '2147483648'],
	['CHOKIDAR_INTERVAL', 'not-a-number'],
] as const)('rejects invalid %s=%s before opening a watcher', async (name, value) => {
	await using fixture = await createDiskFixture({ 'app.mjs': 'initial' })
	const file = resolve(fixture.path, 'app.mjs')
	const onError = vi.fn()
	const watcher = createHostDependencyWatch({ onChange: async () => {}, onError })
	vi.stubEnv(name, value)
	try {
		await expect(watcher.replace([file])).rejects.toThrow(`${name}=${JSON.stringify(value)}`)
		expect(watcher.covers(file)).toBe(false)
		expect(onError).not.toHaveBeenCalled()
	} finally {
		vi.unstubAllEnvs()
		await watcher.close()
	}
})

it('keeps callback replacement separate from final callback draining', async () => {
	await using fixture = await createDiskFixture({ 'app.mjs': 'initial', 'dependency.mjs': 'dep' })
	const file = resolve(fixture.path, 'app.mjs')
	const dependency = resolve(fixture.path, 'dependency.mjs')
	const replaced = Promise.withResolvers<void>()
	const onError = vi.fn()
	const watcher = createHostDependencyWatch({
		async onChange() {
			await watcher.replace([file, dependency])
			replaced.resolve()
		},
		onError,
	})
	try {
		await watcher.replace([file])
		await writeFile(file, 'updated')
		await replaced.promise
		expect(watcher.covers(dependency)).toBe(true)
		expect(onError).not.toHaveBeenCalled()
	} finally {
		await watcher.close()
	}
})

it('observes added and re-added files and stops forwarding removed files', async () => {
	await using fixture = await createDiskFixture({
		'a.mjs': 'a0',
		'b.mjs': 'b0',
	})
	const fileA = resolve(fixture.path, 'a.mjs')
	const fileB = resolve(fixture.path, 'b.mjs')
	const events: string[] = []
	const errors: unknown[] = []
	const watcher = createHostDependencyWatch({
		async onChange(path, type) {
			events.push(`${type}:${path === fileA ? 'a' : 'b'}:${await readFile(path, 'utf8')}`)
		},
		onError: (error) => errors.push(error),
	})
	try {
		await watcher.replace([fileA])
		await watcher.replace([fileA, fileB])
		expect(watcher.covers(fileA)).toBe(true)
		expect(watcher.covers(fileB)).toBe(true)
		await writeFile(fileB, 'b1')
		await vi.waitFor(() => expect(events).toEqual(['update:b:b1']))

		await watcher.replace([fileB])
		expect(watcher.covers(fileA)).toBe(false)
		expect(watcher.covers(fileB)).toBe(true)
		await writeFile(fileA, 'a1-ignored')
		await writeFile(fileB, 'b2')
		await vi.waitFor(() => expect(events).toEqual(['update:b:b1', 'update:b:b2']))

		await watcher.replace([fileA, fileB])
		await writeFile(fileA, 'a2')
		await vi.waitFor(() => expect(events).toEqual(['update:b:b1', 'update:b:b2', 'update:a:a2']))
		expect(errors).toEqual([])
	} finally {
		await watcher.close()
	}
})
