import { execFile } from 'node:child_process'
import { mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createRequire } from 'node:module'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'
import { readCommandManifest, writeCommandPackage } from '../src/sdk'

const require = createRequire(import.meta.url)
const exec = promisify(execFile)
const descriptor = {
	node: { name: 'private-deployment' },
	name: 'weather.forecast',
	description: 'Forecast',
	inputSchema: {
		type: 'object',
		required: ['city'],
		properties: { city: { anyOf: [{ const: '上海' }, { const: '海口' }] } },
		additionalProperties: false,
	},
	outputSchema: {
		$ref: 'Weather',
		$defs: {
			RegionMap: { $id: 'RegionMap', type: 'object', additionalProperties: { $ref: 'RegionMap' } },
			Weather: {
				$id: 'Weather',
				type: 'object',
				properties: {
					temp: { type: 'number' },
					nearby: { type: 'array', items: { $ref: 'Weather' } },
					regions: { $ref: 'RegionMap' },
				},
				required: ['temp'],
				additionalProperties: false,
			},
		},
	},
}
it('rebuilds an installable native RPC declaration offline and keeps the prior complete package on rejection', async () => {
	const root = await mkdtemp(join(tmpdir(), 'pluxel-command-sdk-'))
	try {
		const out = join(root, 'node_modules', 'app-commands')
		const selected = {
			weather: {
				'weekly.forecast': {
					...descriptor,
					requiredContexts: ['weather.region', 'request.origin'],
				},
				save: {
					...descriptor,
					inputSchema: {
						type: 'object',
						properties: { label: { type: 'string' }, requiredDefault: { $ref: 'Label' } },
						required: ['requiredDefault'],
						additionalProperties: true,
						$defs: { Label: { $id: 'Label', type: 'string', default: 'ready' } },
					},
					outputSchema: { type: 'object', properties: {}, additionalProperties: false },
				},
			},
		}
		await writeCommandPackage(selected, { out, name: 'app-commands' })
		const pkg = await readFile(join(out, 'package.json'), 'utf8')
		await writeCommandPackage(JSON.parse(JSON.stringify(selected)), { out, name: 'app-commands' })
		expect(await readFile(join(out, 'package.json'), 'utf8')).toEqual(pkg)
		const data = await readFile(join(out, JSON.parse(pkg).exports['./commands.json']), 'utf8')
		expect(data).not.toContain('private-deployment')
		const manifest = await readCommandManifest(JSON.parse(data))
		expect(manifest.commands.find(({ method }) => method === 'weekly.forecast')).toMatchObject({
			requiredContexts: ['request.origin', 'weather.region'],
		})
		await expect(
			writeCommandPackage({ weather: { dup: descriptor } }, { out, name: 'app-commands' }),
		).rejects.toThrow(/weather.dup/)
		expect(await readFile(join(out, 'package.json'), 'utf8')).toEqual(pkg)
		const conflict = await Promise.allSettled([
			writeCommandPackage(selected, { out: join(root, 'claim'), name: 'first' }),
			writeCommandPackage(selected, { out: join(root, 'claim'), name: 'second' }),
		])
		expect(conflict.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected'])
		await symlink(
			dirname(dirname(require.resolve('capnweb'))),
			join(root, 'node_modules/capnweb'),
			'dir',
		)
		// Checking the emitted declarations as a source file keeps strict checking of our own types
		// while skipLibCheck allows the browser consumer to omit Cap’n Web’s optional Node types.
		const generated = await readFile(join(out, JSON.parse(pkg).types), 'utf8')
		expect(generated).toContain('/** Requires context: request.origin, weather.region */')
		await writeFile(join(root, 'generated.mts'), generated)
		await writeFile(
			join(root, 'consumer.mts'),
			[
				"import {newHttpBatchRpcSession} from 'capnweb'",
				"import type {AppCommands} from 'app-commands'",
				"using api = newHttpBatchRpcSession<AppCommands>('https://app.example')",
				'const weather = api.weather',
				"using report = weather['weekly.forecast']({city:'上海'})",
				'const temp:number = await report.temp',
				'// @ts-expect-error unsupported city',
				"weather['weekly.forecast']({city:'unknown'})",
				'// @ts-expect-error unknown output field',
				'report.nonexistent',
				'interface Saved { label?: string; tag: string }',
				'declare const saved: Saved',
				'using empty = weather.save(saved)',
				'weather.save({ label: "value", extra: 5 })',
				'// @ts-expect-error empty reply has no arbitrary fields',
				'empty.nonexistent',
			].join('\n'),
		)
		await exec(
			process.execPath,
			[
				join(dirname(require.resolve('typescript/package.json')), 'bin/tsc'),
				'--module',
				'nodenext',
				'--target',
				'esnext',
				'--strict',
				'--skipLibCheck',
				'--noEmit',
				'consumer.mts',
				'generated.mts',
			],
			{ cwd: root },
		)
		await writeCommandPackage(
			{
				weather: {
					...selected.weather,
					'weekly.forecast': { ...descriptor, description: 'Updated description' },
				},
			},
			{ out, name: 'app-commands' },
		)
		const finalPackage = JSON.parse(await readFile(join(out, 'package.json'), 'utf8'))
		expect(finalPackage.types).not.toEqual(JSON.parse(pkg).types)
		const emitted = await readdir(out)
		expect(emitted.sort()).toEqual(['package.json', ...finalPackage.files].sort())
	} finally {
		await rm(root, { recursive: true, force: true })
	}
})
