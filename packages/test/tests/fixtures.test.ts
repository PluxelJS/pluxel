import { expect, it } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'
import { finished } from 'node:stream/promises'
import { assertContractExports } from '@pluxel/test'
import { createDiskFixture, createMemoryFixture } from '@pluxel/test/fixtures'

it.each([
	{ mode: 'memory', create: createMemoryFixture },
	{ mode: 'disk', create: createDiskFixture },
])(
	'$mode fixtures expose callback writes, encoding-aware reads, and no internal vfs leak',
	async ({ create }) => {
		await using fixture = await create({ 'value.txt': 'initial' })
		expect('vfs' in fixture).toBe(false)
		const path = fixture.getPath('value.txt')
		await new Promise<void>((resolve, reject) => {
			fixture.fs.writeFile(path, 'callback', (error) => (error ? reject(error) : resolve()))
		})
		expect(() => Reflect.apply(fixture.fs.writeFile, fixture.fs, [path, 'lost'])).toThrow(TypeError)

		const textAsync: string = await fixture.fsp.readFile(path, 'utf8')
		expect(textAsync).toBe('callback')
		const textObjAsync: string = await fixture.fsp.readFile(path, { encoding: 'utf8' })
		expect(textObjAsync).toBe('callback')
		const bytesAsync: Buffer = await fixture.fsp.readFile(path)
		expect(Buffer.isBuffer(bytesAsync)).toBe(true)
		expect(bytesAsync.toString('utf8')).toBe('callback')
		const bytesNullAsync: Buffer = await fixture.fsp.readFile(path, { encoding: null })
		expect(Buffer.isBuffer(bytesNullAsync)).toBe(true)

		const textSync: string = fixture.fs.readFileSync(path, 'utf8')
		expect(textSync).toBe('callback')
		const textObjSync: string = fixture.fs.readFileSync(path, { encoding: 'utf8' })
		expect(textObjSync).toBe('callback')
		const bytesSync: Buffer = fixture.fs.readFileSync(path)
		expect(Buffer.isBuffer(bytesSync)).toBe(true)
		expect(bytesSync.toString('utf8')).toBe('callback')
		const bytesNullSync: Buffer = fixture.fs.readFileSync(path, { encoding: null })
		expect(Buffer.isBuffer(bytesNullSync)).toBe(true)
	},
)

it('isolates in-memory fixtures and matches native missing-parent behavior', async () => {
	await using first = await createMemoryFixture({ 'value.txt': 'first' })
	await using second = await createMemoryFixture({ 'value.txt': 'second' })
	const path = first.getPath('missing/file.txt')
	await expect(first.fsp.writeFile(path, 'text')).rejects.toMatchObject({ code: 'ENOENT' })
	const failed = first.fs.createWriteStream(path)
	const stopped = finished(failed)
	failed.end('text')
	await expect(stopped).rejects.toMatchObject({ code: 'ENOENT' })
	expect(first.fs.existsSync(first.getPath('missing'))).toBe(false)

	const copied = first.getPath('copy.txt')
	first.fs.cpSync(first.getPath('value.txt'), copied)
	await expect(first.fsp.readFile(copied, 'utf8')).resolves.toBe('first')
	const stream = first.fs.createWriteStream(copied)
	const written = finished(stream)
	stream.end('changed')
	await written
	await expect(first.fsp.readFile(copied, 'utf8')).resolves.toBe('changed')
	await expect(second.readFile('value.txt', 'utf8')).resolves.toBe('second')
	expect(existsSync(copied)).toBe(false)
})

it('creates readable native files under the requested temporary directory and closes/disposes idempotently', async () => {
	await using parent = await createDiskFixture({ 'parent.txt': 'keep' })
	const child = await createDiskFixture({ 'child.txt': 'disk' }, { tempDir: parent.path })
	const path = child.getPath('child.txt')
	expect(path.startsWith(parent.path)).toBe(true)
	expect(readFileSync(path, 'utf8')).toBe('disk')
	const closing = child.close()
	expect(child[Symbol.asyncDispose]()).toBe(closing)
	await closing
	await child.close()
	await child[Symbol.asyncDispose]()
	expect(existsSync(path)).toBe(false)
	expect(existsSync(parent.getPath('parent.txt'))).toBe(true)
})

it('rejects native storage options a fixture cannot own', async () => {
	await expect(
		Reflect.apply(createMemoryFixture, undefined, [{}, { tempDir: '/tmp/ignored' }]),
	).rejects.toThrow('tempDir')
	for (const create of [createMemoryFixture, createDiskFixture]) {
		await expect(Reflect.apply(create, undefined, [{}, { fs: {} }])).rejects.toThrow('fs')
	}
})

it('checks contract identity and detects indirect root evaluation in independent processes', async () => {
	await using fixture = await createDiskFixture({
		'package.json': JSON.stringify({
			name: '@fixture/contract-test',
			exports: { '.': './index.mjs', './contracts': './contracts.mjs' },
		}),
		'index.mjs':
			"export { read } from './contracts.mjs'\nprocess.on('exit', () => console.log('cleanup'))",
		'contracts.mjs': 'export const read = {}',
		'bridge.mjs': "import './index.mjs'",
	})
	const check = () =>
		assertContractExports({
			root: fixture.path,
			subpath: './contracts',
			exports: ['read'],
		})
	const report = await check()
	expect(report.loaded).toContain(report.entry)
	expect(report.loaded).not.toContain(report.main)
	await fixture.fsp.writeFile(fixture.getPath('index.mjs'), 'export const read = {}')
	await expect(check()).rejects.toThrow('Different contract identity for read')
	await fixture.fsp.writeFile(fixture.getPath('index.mjs'), 'export const other = {}')
	await expect(check()).rejects.toThrow('Missing shared export read')
	await fixture.fsp.writeFile(
		fixture.getPath('contracts.mjs'),
		"import './bridge.mjs'; export const read = {}",
	)
	await expect(check()).rejects.toThrow(
		'@fixture/contract-test/contracts -> ./bridge.mjs -> ./index.mjs',
	)
	await fixture.fsp.writeFile(
		fixture.getPath('contracts.mjs'),
		"await import('./index.mjs').catch(() => {})\nexport const read = {}",
	)
	await expect(check()).rejects.toThrow('loads the package root')
})

it('can check an arbitrary public subpath without evaluating the root or requiring re-exports', async () => {
	await using fixture = await createDiskFixture({
		'package.json': JSON.stringify({
			name: '@fixture/isolated',
			exports: { '.': './index.mjs', './reports': './declarations.mjs' },
		}),
		'index.mjs': "throw new Error('Root must stay unevaluated')",
		'declarations.mjs': 'export const read = {}',
	})
	const report = await assertContractExports({ root: fixture.path, subpath: './reports' })
	expect(report.loaded).toContain(report.entry)
	expect(report.loaded).not.toContain(report.main)
})
