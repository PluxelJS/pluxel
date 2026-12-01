import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, symlink, writeFile, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'

const run = promisify(execFile)
it('preflights the YAML file and the supplied built application without starting the plugin', async () => {
	const root = await mkdtemp(join(import.meta.dirname, '.deployment-'))
	try {
		await mkdir(join(root, 'node_modules/@pluxel'), { recursive: true })
		for (const name of ['core', 'host'])
			await symlink(
				resolve(import.meta.dirname, '../../', name),
				join(root, 'node_modules/@pluxel', name),
				'dir',
			)
		await writeFile(
			join(root, 'package.json'),
			JSON.stringify({ name: 'offline-test', version: '1.0.0', type: 'module' }),
		)
		await writeFile(
			join(root, 'app.mjs'),
			`
import {Plugin,BasePlugin} from '@pluxel/core'
import {__setPluginDefinition,__setPluginConfig,PLUGIN_LOWERING_ABI_VERSION} from '@pluxel/core/toolchain'
const schema={'~standard':{version:1,vendor:'test',validate(input){return typeof input.count === 'bigint'?{value:input}:{issues:[{message:'Expected bigint',path:['count']}]}}}}
export class Bot extends BasePlugin {init(){throw new Error('unexpected startup')}}
Plugin()(Bot)
__setPluginConfig(Bot,{abiVersion:PLUGIN_LOWERING_ABI_VERSION,fieldName:'config',schema})
__setPluginDefinition(Bot,{abiVersion:PLUGIN_LOWERING_ABI_VERSION,kind:'plugin',definition:{entry:{kind:'package-root',packageName:'offline-test'},exportName:'Bot'}})
export default () => ({plugins:[{plugin:Bot}],prepare(){throw new Error('unexpected preparation')}})
`,
		)
		const source = (count: string) =>
			`version: 1\npluginNodes:\n  'package:offline-test::Bot':\n    config:\n      count: ${count}\n`
		const validate = (...args: string[]) =>
			run(
				process.execPath,
				[
					resolve(import.meta.dirname, '../dist/cli.mjs'),
					'config',
					'validate',
					'--root',
					root,
					...args,
				],
				{ cwd: root },
			)
		await writeFile(join(root, 'pluxel.yaml'), source('!bigint 1'))
		const structural = await validate()
		expect(JSON.parse(structural.stdout)).toMatchObject({
			document: { status: 'valid' },
			nodes: [{ status: 'unverified' }],
		})
		const checked = await validate('--application', 'app.mjs')
		expect(JSON.parse(checked.stdout).nodes[0].status).toBe('valid')
		for (const [input, stage, field, line] of [
			[source('!not-a-tag 1'), 'yaml', 'count', 5],
			[source('9007199254740993'), 'yaml', 'count', 5],
			[source('1').replace('config:', 'unexpected:'), 'deployment', 'unexpected', 4],
		] as const) {
			await writeFile(join(root, 'pluxel.yaml'), input)
			const failure = await validate().then(
				() => {
					throw new Error('Expected invalid deployment file')
				},
				(error: { code: number; stdout: string }) => {
					expect(error.code).toBe(1)
					return JSON.parse(error.stdout)
				},
			)
			expect(failure).toMatchObject({
				document: {
					status: 'invalid',
					issue: {
						stage,
						node: 'package:offline-test::Bot',
						path: expect.arrayContaining([field]),
						line,
						column: expect.any(Number),
					},
				},
			})
		}
		await writeFile(join(root, 'pluxel.yaml'), source('1'))
		await expect(validate('--application', 'app.mjs')).rejects.toMatchObject({
			code: 1,
			stdout: expect.stringContaining('Expected bigint'),
		})
	} finally {
		await rm(root, { recursive: true, force: true })
	}
})
