import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, readFile, symlink, writeFile, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'

const run = promisify(execFile)
it('preflights the YAML file and the supplied built application without starting the plugin', async ({
	signal,
}) => {
	const root = await mkdtemp(join(import.meta.dirname, '.deployment-'))
	try {
		await mkdir(join(root, 'node_modules/@pluxel'), { recursive: true })
		for (const name of ['core', 'host'])
			await symlink(
				resolve(import.meta.dirname, '../../', name),
				join(root, 'node_modules/@pluxel', name),
				'dir',
			)
		await symlink(
			resolve(import.meta.dirname, '../../host/node_modules/valibot'),
			join(root, 'node_modules/valibot'),
			'dir',
		)
		await writeFile(
			join(root, 'package.json'),
			JSON.stringify({ name: 'offline-test', version: '1.0.0', type: 'module' }),
		)
		await writeFile(
			join(root, 'app.mjs'),
			`
import {Plugin,BasePlugin,PLUXEL_SPEC} from '@pluxel/core'
import * as v from 'valibot'
import {defineApplication, plugin, fromEnv} from '@pluxel/host'
import {__setPluginDefinition,__setPluginConfig,PLUGIN_LOWERING_ABI_VERSION} from '@pluxel/core/toolchain'
const schema={'~standard':{version:1,vendor:'test',validate(input){return typeof input.count === 'bigint'?{value:input}:{issues:[{message:'Expected bigint',path:['count']}]}}}}
const chartSchema=v.object({label:v.optional(v.string(),'report')})
export class Bot extends BasePlugin {static [PLUXEL_SPEC]={config:schema};init(){throw new Error('unexpected startup')}}
Plugin()(Bot)
__setPluginConfig(Bot,{abiVersion:PLUGIN_LOWERING_ABI_VERSION,fieldName:'config',schema})
__setPluginDefinition(Bot,{abiVersion:PLUGIN_LOWERING_ABI_VERSION,kind:'plugin',definition:{entry:{kind:'package-root',packageName:'offline-test'},exportName:'Bot'}})
export class Chart extends BasePlugin {static [PLUXEL_SPEC]={forkable:true,config:chartSchema}}
Plugin()(Chart)
__setPluginConfig(Chart,{abiVersion:PLUGIN_LOWERING_ABI_VERSION,fieldName:'config',schema:chartSchema})
__setPluginDefinition(Chart,{abiVersion:PLUGIN_LOWERING_ABI_VERSION,kind:'plugin',forkable:true,definition:{entry:{kind:'package-root',packageName:'offline-test'},exportName:'Chart'}})
export default defineApplication((startup) => {
	if (!startup.validateOnly) throw new Error('expected declaration-only mode')
	return {
		plugins:[
			plugin(Bot, {vault:{token:fromEnv('PLUXEL_TEST_VAULT_TOKEN')}}),
			plugin(Chart),
		],
		prepare(){throw new Error('unexpected preparation')},
	}
})
`,
		)
		const source = (count: string) =>
			`version: 1\npluginNodes:\n  'package:offline-test::Bot':\n    config:\n      count: ${count}\n`
		const config = (command: string, ...args: string[]) =>
			run(
				process.execPath,
				[
					resolve(import.meta.dirname, '../dist/cli.mjs'),
					'agent',
					command,
					'--root',
					root,
					...args,
				],
				{ cwd: root, signal },
			)
		const validate = (...args: string[]) => config('validate-config', ...args)
		await writeFile(join(root, 'pluxel.yaml'), source('!bigint 1'))
		const structural = await validate()
		expect(JSON.parse(structural.stdout)).toMatchObject({
			document: { status: 'valid' },
			nodes: [{ status: 'unverified' }],
		})
		const checked = await validate('--application', 'app.mjs', '--no-env')
		const direct = await run(
			process.execPath,
			[
				'--input-type=module',
				'--eval',
				`import { validateDeploymentFile } from '@pluxel/agent-sdk'
const file = { root: process.cwd(), file: 'pluxel.yaml' }
const app = { ...file, application: 'app.mjs' }
const structural = await validateDeploymentFile(file)
const saved = await validateDeploymentFile(app)
const draft = await validateDeploymentFile({ ...app, text: process.argv[1] })
console.log(JSON.stringify({ structural, saved, draft }))`,
				source('1'),
			],
			{ cwd: root, signal },
		)
		const sdk = JSON.parse(direct.stdout)
		expect(sdk.structural).toEqual(JSON.parse(structural.stdout))
		expect(sdk.saved).toEqual(JSON.parse(checked.stdout))
		expect(sdk.draft.status).toBe('invalid')
		expect(sdk.draft.nodes[0]).toMatchObject({
			node: 'package:offline-test::Bot',
			status: 'invalid',
			issues: [{ message: 'Expected bigint', line: 5 }],
		})
		expect(await readFile(join(root, 'pluxel.yaml'), 'utf8')).toBe(source('!bigint 1'))
		expect(JSON.parse(checked.stdout)).toMatchObject({
			status: 'unverified',
			policy: { status: 'valid' },
			nodes: [{ node: 'package:offline-test::Bot', status: 'valid' }, { status: 'valid' }],
			unverifiedSecrets: [],
			unverifiedVault: [{ node: 'package:offline-test::Bot', source: 'env', status: 'unverified' }],
		})
		await expect(
			validate('--application', 'app.mjs', '--no-env', '--strict'),
		).rejects.toMatchObject({
			code: 1,
			stdout: expect.stringContaining('PLUXEL_TEST_VAULT_TOKEN'),
		})
		await writeFile(join(root, 'test.env'), 'PLUXEL_TEST_VAULT_TOKEN=synthetic-fixture\n')
		const withBindings = ['--application', 'app.mjs', '--no-env', '--env-file', 'test.env']
		const strict = await validate(...withBindings, '--strict')
		expect(JSON.parse(strict.stdout).unverifiedVault).toEqual([])
		expect(strict.stdout).not.toContain('synthetic-fixture')
		const effective = await config(
			'show-effective-config',
			'--application',
			'app.mjs',
			'--node',
			'package:offline-test::Bot',
		)
		expect(JSON.parse(effective.stdout).nodes[0].effective).toMatchObject({
			input: { count: { $pluxel: ['bigint', '1'] } },
			sources: [{ kind: 'saved', path: ['count'] }],
		})
		const schema = await config(
			'show-config-schema',
			'--application',
			'app.mjs',
			'--node',
			'package:offline-test::Chart',
		)
		expect(JSON.parse(schema.stdout)).toMatchObject({
			type: 'object',
			properties: { label: { type: 'string' } },
		})
		const fork = 'package:offline-test::Chart#fork=tenant'
		const policyOnly = 'package:offline-test::Chart#fork=spare'
		const withFork = (deploy: boolean) =>
			source('!bigint 1') +
			`  '${fork}': {deploy: ${deploy}, config: {label: 99}}\n  '${policyOnly}': {deploy: false}\n`
		await writeFile(join(root, 'pluxel.yaml'), withFork(false))
		const parked = await validate(...withBindings)
		const report = JSON.parse(parked.stdout)
		expect(report).toMatchObject({
			status: 'unverified',
			policy: { status: 'valid' },
			unverifiedSecrets: [],
			unverifiedVault: [],
		})
		expect(report.nodes).toContainEqual({
			node: fork,
			status: 'unverified',
			reason: 'Fork is not deployed',
		})
		expect(report.nodes).not.toContainEqual(expect.objectContaining({ node: policyOnly }))
		await expect(validate(...withBindings, '--strict')).rejects.toMatchObject({
			code: 1,
			stdout: parked.stdout,
		})
		await writeFile(join(root, 'pluxel.yaml'), withFork(true))
		await expect(validate(...withBindings, '--format', 'text')).rejects.toMatchObject({
			code: 1,
			stdout: expect.stringContaining(`${fork} — invalid`),
		})
		await writeFile(
			join(root, 'pluxel.yaml'),
			"version: 1\npluginNodes:\n  'package:offline-test::Bot#fork=tenant':\n    deploy: true\n",
		)
		await expect(validate('--application', 'app.mjs', '--format', 'text')).rejects.toMatchObject({
			code: 1,
			stdout: expect.stringContaining('fork'),
		})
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
}, 30_000)
