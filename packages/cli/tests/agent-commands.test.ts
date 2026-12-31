import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, expect, it } from 'vitest'
import { createDevFixture } from '../../agent-sdk/tests/helpers/dev-fixture'

const execute = promisify(execFile)
const bin = fileURLToPath(new URL('../bin/pluxel.mjs', import.meta.url))
const cleanup: Array<() => Promise<void>> = []
afterEach(async () => {
	for (const close of cleanup.splice(0).toReversed()) await close()
})

async function run(
	cwd: string,
	args: string[],
	environment: Record<string, string> = {},
	nodeArgs: string[] = [],
) {
	const env = { ...process.env, ...environment }
	delete env.NODE_OPTIONS
	delete env.NODE_PATH
	try {
		return {
			...(await execute(process.execPath, [...nodeArgs, bin, ...args], {
				cwd,
				env,
				timeout: 15_000,
			})),
			code: 0,
		}
	} catch (error) {
		if (!(error instanceof Error) || !('code' in error) || typeof error.code !== 'number')
			throw error
		return error as Error & { code: number; stdout: string; stderr: string }
	}
}

async function project() {
	const root = await mkdtemp(join(tmpdir(), 'pluxel-agent-commands-'))
	cleanup.push(() => rm(root, { recursive: true, force: true }))
	const web = join(root, 'web')
	const nested = join(root, 'nested')
	await mkdir(web)
	await mkdir(nested)
	await writeFile(join(root, 'package.json'), JSON.stringify({ pluxel: { dev: { app: 'web' } } }))
	await writeFile(join(root, 'pnpm-workspace.yaml'), 'packages: []\n')
	await writeFile(join(web, 'package.json'), '{}')
	await writeFile(join(nested, 'package.json'), JSON.stringify({ pluxel: { dev: '.' } }))
	return { root, web, nested }
}

it('mounts SDK commands on the executable and preserves nested profile routing, progress and receipts', async () => {
	const { root, web, nested } = await project()
	const outer = await createDevFixture({ root: web })
	const inner = await createDevFixture({ root: nested })
	cleanup.push(
		() => outer.close(),
		() => inner.close(),
	)
	const file = join(web, 'task.ts')
	const nestedFile = join(nested, 'task.ts')
	await writeFile(file, 'export default () => null')
	await writeFile(nestedFile, 'export default () => null')
	const status = await run(nested, ['agent', 'show-dev-status', '--root', root, '--profile', 'app'])
	expect(status).toMatchObject({ code: 0, stderr: '' })
	expect(JSON.parse(status.stdout)).toMatchObject({
		ok: true,
		value: {
			workspace: root,
			root: web,
			profile: 'app',
			instances: [{ instanceId: outer.instance.instanceId }],
		},
	})
	for (const args of [
		['agent', 'run-script', file, '--input', '{"count":4}'],
		['agent', 'control-hmr', 'pause'],
	]) {
		const receiptFile = `${args[1]}.receipt`
		const result = await run(nested, [
			...args,
			'--root',
			root,
			'--profile',
			'app',
			'--receipt-file',
			receiptFile,
		])
		expect(result.code).toBe(0)
		const output = JSON.parse(result.stdout)
		expect(output.ok).toBe(true)
		expect(output.value.run).toMatchObject({
			instanceId: outer.instance.instanceId,
			state: 'succeeded',
		})
		const stages = result.stderr
			.trim()
			.split('\n')
			.map((line) => JSON.parse(line))
		expect(stages).toEqual([
			{ stage: 'prepared', receipt: output.value.receipt },
			{ stage: 'accepted', receipt: output.value.receipt },
		])
		expect(await readFile(join(nested, receiptFile), 'utf8')).toBe(output.value.receipt + '\n')
		const query = args[1] === 'run-script' ? 'get-script-result' : 'cancel-script'
		const queried = await run(nested, ['agent', query, '--receipt-file', receiptFile])
		expect({ code: queried.code, stderr: queried.stderr }).toEqual({ code: 0, stderr: '' })
		expect(JSON.parse(queried.stdout)).toEqual({ ok: true, value: output.value })
		const invalid = await run(nested, ['agent', query, output.value.receipt, '--root', root])
		expect(invalid).toMatchObject({ code: 1, stderr: '' })
		expect(JSON.parse(invalid.stdout)).toMatchObject({
			ok: false,
			error: { code: 'invalid_input', receipt: output.value.receipt },
		})
	}
	const submission = outer.requests.find((request) => request.method === 'submit')
	expect(submission?.input).toMatchObject({
		input: { count: 4 },
		timeoutMs: 30000,
		code: { exportName: 'default' },
	})
	expect(inner.requests.some((request) => !['connect', 'describe'].includes(request.method))).toBe(
		false,
	)
	const nearest = await run(nested, ['agent', 'run-script', 'task.ts'])
	expect(nearest.code).toBe(0)
	expect(JSON.parse(nearest.stdout).value.run.instanceId).toBe(inner.instance.instanceId)
}, 30_000)

it('shows a bare Vite root and reports the incompatible discovery record through the executable', async () => {
	const fixture = await createDevFixture()
	cleanup.push(() => fixture.close())
	const { root, instance, record } = fixture
	const status = () => run(root, ['agent', 'show-dev-status'])
	const ready = await status()
	expect(ready).toMatchObject({ code: 0, stderr: '' })
	expect(JSON.parse(ready.stdout)).toMatchObject({
		ok: true,
		value: { workspace: root, root, instances: [{ instanceId: instance.instanceId }] },
	})
	const previousProtocol = instance.protocol - 1
	await writeFile(record, JSON.stringify({ ...instance, protocol: previousProtocol }))
	const incompatible = await status()
	expect(incompatible).toMatchObject({ code: 1, stderr: '' })
	expect(JSON.parse(incompatible.stdout)).toMatchObject({
		ok: false,
		error: {
			code: 'protocol_mismatch',
			context: {
				root,
				recordFile: record,
				expectedProtocol: instance.protocol,
				actualProtocol: previousProtocol,
			},
		},
	})
	expect(incompatible.stdout).not.toContain(instance.nonce)
	expect(incompatible.stdout).not.toContain(instance.socketPath)
}, 30_000)

it('reports candidate instances as terminal options and requires explicit selection', async () => {
	const { root, web } = await project()
	const outer = await createDevFixture({ root: web })
	const another = await createDevFixture({ root: web })
	cleanup.push(
		() => outer.close(),
		() => another.close(),
	)
	const file = join(web, 'task.ts')
	await writeFile(file, 'export default () => null')
	const status = await run(web, ['agent', 'show-dev-status', '--root', root, '--profile', 'app'])
	expect(status).toMatchObject({ code: 0, stderr: '' })
	const instances = JSON.parse(status.stdout).value.instances as { instanceId: string }[]
	const ids = instances.map((instance) => instance.instanceId).sort()
	expect(ids).toEqual([outer.instance.instanceId, another.instance.instanceId].sort())
	const ambiguous = await run(web, [
		'agent',
		'run-script',
		file,
		'--root',
		root,
		'--profile',
		'app',
	])
	expect({ code: ambiguous.code, stderr: ambiguous.stderr }).toEqual({ code: 1, stderr: '' })
	const failure = JSON.parse(ambiguous.stdout)
	expect(failure).toMatchObject({
		ok: false,
		error: { code: 'ambiguous_instance', hint: expect.stringContaining('--instance ID') },
	})
	expect(
		failure.error.candidates.map((item: { instanceId: string }) => item.instanceId).sort(),
	).toEqual(ids)
	expect(outer.requests.some(({ method }) => method === 'submit')).toBe(false)
	expect(another.requests.some(({ method }) => method === 'submit')).toBe(false)
	const selected = await run(web, [
		'agent',
		'run-script',
		file,
		'--root',
		root,
		'--profile',
		'app',
		'--instance',
		instances[0]!.instanceId,
	])
	expect(selected.code).toBe(0)
	expect(JSON.parse(selected.stdout)).toMatchObject({
		ok: true,
		value: { run: { instanceId: instances[0]!.instanceId, state: 'succeeded' } },
	})
}, 30_000)

it('rejects retired command shapes through the executable', async () => {
	const { root } = await project()
	for (const args of [
		['dev'],
		['dev', '--no-reuse'],
		['dev', 'status'],
		['dev', '--profile', 'app', 'hmr', 'pause'],
		['dev', '--', 'instances'],
		['dev', 'sync', '--help'],
		['plugins', '.'],
		['script', 'run', 'task.ts'],
		['config', 'validate'],
		['agent', 'dev', 'status'],
		['agent', 'list-dev-instances'],
		['agent', 'validate-config', 'surplus'],
	]) {
		const invalid = await run(root, args)
		expect({ args, code: invalid.code }).toEqual({ args, code: 1 })
	}
})

it('discovers plugin files and node addresses from package and directory arguments together', async () => {
	const { root, web } = await project()
	await writeFile(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - plugins/*\n')
	for (const name of ['Mail', 'Search']) {
		const dir = join(root, 'plugins', name)
		await mkdir(join(dir, 'src'), { recursive: true })
		await writeFile(
			join(dir, 'package.json'),
			JSON.stringify({
				name: `@fixture/${name.toLowerCase()}`,
				exports: { '.': './src/index.ts' },
			}),
		)
		await writeFile(
			join(dir, 'src/index.ts'),
			`import { BasePlugin, Plugin } from '@pluxel/core'
@Plugin() export class ${name} extends BasePlugin {}
throw new Error('Author module was evaluated')`,
		)
	}
	const args = [
		'agent',
		'find-plugin-sources',
		'@fixture/mail',
		'--root',
		root,
		'--',
		'./plugins/Search/src',
	]
	const [compact, result, emptyCompact, emptyJson, ...invalidResults] = await Promise.all([
		run(web, args),
		run(web, [...args.slice(0, 2), '--json', ...args.slice(2)]),
		run(root, ['agent', 'find-plugin-sources', './web']),
		run(root, ['agent', 'find-plugin-sources', './web', '--json']),
		...[
			[],
			['--typo', '.'],
			['--root'],
			['.', '--root='],
			['--app-entry'],
			['.', '--app-entry='],
		].map((invalidArgs) => run(root, ['agent', 'find-plugin-sources', ...invalidArgs])),
	])
	expect(compact).toMatchObject({
		code: 0,
		stderr: '',
		stdout: [
			'plugins/Mail/src/index.ts:2:18  plugin  package:@fixture/mail::Mail',
			'plugins/Search/src/index.ts:2:18  plugin  package:@fixture/search::Search',
			'',
		].join('\n'),
	})
	expect({ code: result.code, stderr: result.stderr }).toEqual({ code: 0, stderr: '' })
	const { findPluginSources } = await import('@pluxel/agent-sdk')
	expect(JSON.parse(result.stdout)).toEqual(
		await findPluginSources(['@fixture/mail', './plugins/Search/src'], { root }),
	)
	expect(JSON.parse(result.stdout)).toMatchObject(
		['Mail', 'Search'].map((name) => {
			const definition = {
				entry: { kind: 'package-root', packageName: `@fixture/${name.toLowerCase()}` },
				exportName: name,
			}
			return {
				definition,
				reference: `package:@fixture/${name.toLowerCase()}::${name}`,
				nodeAddress: { definition, variant: 'default' },
				declaration: { file: join(root, 'plugins', name, 'src/index.ts'), start: { line: 2 } },
			}
		}),
	)
	expect(emptyCompact).toMatchObject({
		code: 0,
		stdout: 'No plugin declarations found.\n',
	})
	expect(emptyJson).toMatchObject({ code: 0, stdout: '[]\n' })
	for (const failure of invalidResults) {
		expect(failure.code).toBe(1)
		expect(failure.stdout).toBe('')
		expect(failure.stderr.trim()).not.toBe('')
	}
}, 30_000)

it('shows the selected source root and reports how to choose a nested application', async () => {
	const { root, web } = await project()
	await mkdir(join(web, 'src'))
	const file = join(web, 'src/local.ts')
	await writeFile(
		file,
		"import { BasePlugin, Plugin } from '@pluxel/core'\n@Plugin() export class Local extends BasePlugin {}",
	)
	await writeFile(join(root, 'app.ts'), "throw new Error('Author module was evaluated')")
	const command = ['agent', 'find-plugin-sources']
	const [ambiguous, compact, selected] = await Promise.all([
		run(root, [...command, './web/src']),
		run(root, [...command, '--root', web, './src']),
		run(web, [...command, '--root', root, '--app-entry', 'app.ts', '--json', './web/src']),
	])
	expect(ambiguous).toMatchObject({ code: 1, stdout: '' })
	expect(ambiguous.stderr).toContain(file)
	expect(ambiguous.stderr).toContain(`--root ${web}`)
	expect(ambiguous.stderr).toContain('--app-entry')
	expect(compact).toMatchObject({
		code: 0,
		stderr: '',
		stdout: `src/local.ts:2:18  plugin  app-root=${web}  source:app/src/local.ts::Local\n`,
	})
	const { findPluginSources, inspectPlugin } = await import('@pluxel/agent-sdk')
	expect(selected).toMatchObject({ code: 0, stderr: '' })
	const rows = JSON.parse(selected.stdout)
	expect(rows).toEqual(
		await findPluginSources(['./web/src'], { root, application: { root: '.', entry: 'app.ts' } }),
	)
	expect(rows[0]).toMatchObject({
		reference: 'source:app/web/src/local.ts::Local',
		context: { root, application: { root, entry: join(root, 'app.ts'), sourceSpaces: [] } },
	})
	const report = await inspectPlugin(rows[0])
	expect(report.data.summary).toEqual(rows[0])
}, 30_000)

it('renders command discovery and leaf help without loading clients or compilers', async () => {
	const { root } = await project()
	const guard = join(root, 'guard.mjs')
	await writeFile(
		guard,
		`import {registerHooks} from 'node:module'
registerHooks({resolve(specifier, context, next) {
 if(specifier==='@pluxel/agent-sdk'||['@pluxel/host','@pluxel/rolldown','@pluxel/services','@pluxel/agent-sdk/internal/client'].some(name=>specifier===name||specifier.startsWith(name+'/'))) throw new Error('Help loaded '+specifier)
 return next(specifier,context)
}})
`,
	)
	const [agentHelp, agentBare, ...leafHelps] = await Promise.all([
		run(root, ['agent', '--help'], {}, ['--import', guard]),
		run(root, ['agent'], {}, ['--import', guard]),
		...[
			[],
			['agent', 'find-plugin-sources'],
			['agent', 'resolve-import'],
			['agent', 'list-packages'],
			['agent', 'sync-control'],
			['agent', 'run-script'],
			['agent', 'validate-config'],
			['agent', 'show-config-schema'],
			['agent', 'show-dev-status'],
			['agent', 'control-hmr'],
			['docs'],
		].map((args) => run(root, [...args, '--help'], {}, ['--import', guard])),
	])
	expect(agentBare).toEqual(agentHelp)
	expect(agentHelp.stdout).toMatch(/@pluxel\/agent-sdk\b(?!\/)/)
	expect(agentHelp.stdout).toContain('@pluxel/agent-sdk/host')
	for (const name of [
		'find-plugin-sources',
		'resolve-import',
		'list-packages',
		'validate-config',
		'show-effective-config',
		'show-config-schema',
		'show-dev-status',
		'control-hmr',
		'sync-control',
		'run-script',
		'get-script-result',
		'cancel-script',
	])
		expect(agentHelp.stdout).toContain(name)
	for (const result of leafHelps) {
		expect({ code: result.code, stderr: result.stderr }).toEqual({ code: 0, stderr: '' })
		expect(result.stdout).toContain('USAGE:')
	}
}, 30_000)

it('resolves imports, traces re-exported symbols and lists workspace packages from the CLI', async () => {
	const root = await mkdtemp(join(tmpdir(), 'pluxel-cli-resolve-'))
	cleanup.push(() => rm(root, { recursive: true, force: true }))
	await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'ws-root', private: true }))
	await writeFile(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n  - plugins/*\n')

	const libDir = join(root, 'packages/shared')
	await mkdir(join(libDir, 'src'), { recursive: true })
	await writeFile(
		join(libDir, 'package.json'),
		JSON.stringify({
			name: '@demo/shared',
			type: 'module',
			private: true,
			exports: {
				'.': { development: './src/index.ts', default: './dist/index.mjs' },
				'./cards': { development: './src/cards.ts', default: './dist/cards.mjs' },
			},
		}),
	)
	await writeFile(
		join(libDir, 'src/impl.ts'),
		'export function buildCard(id: string) {\n  return { id }\n}\n',
	)
	await writeFile(join(libDir, 'src/cards.ts'), "export { buildCard } from './impl'\n")
	await writeFile(join(libDir, 'src/index.ts'), "export * from './cards'\n")

	const pluginDir = join(root, 'plugins/demo')
	await mkdir(join(pluginDir, 'src'), { recursive: true })
	await writeFile(
		join(pluginDir, 'package.json'),
		JSON.stringify({
			name: '@demo/plugin',
			type: 'module',
			private: true,
			exports: { '.': { '@pluxel/hmr': './src/index.ts', default: './dist/index.mjs' } },
		}),
	)
	await writeFile(join(pluginDir, 'src/index.ts'), 'export class DemoPlugin {}\n')

	const listed = await run(root, ['agent', 'list-packages'])
	expect(listed.code).toBe(0)
	expect(listed.stdout).toContain('@demo/shared')
	expect(listed.stdout).toContain('packages/shared')
	expect(listed.stdout).toContain('[., ./cards]')
	expect(listed.stdout).toContain('@demo/plugin')
	expect(listed.stdout).toContain('(plugin)')

	const pluginsOnly = await run(root, ['agent', 'list-packages', '--plugins', '--json'])
	expect(pluginsOnly.code).toBe(0)
	expect(JSON.parse(pluginsOnly.stdout)).toMatchObject([{ name: '@demo/plugin', isPlugin: true }])

	const resolved = await run(root, [
		'agent',
		'resolve-import',
		'@demo/shared/cards',
		'@demo/shared#buildCard',
	])
	expect(resolved.code).toBe(0)
	expect(resolved.stdout).toContain('@demo/shared/cards -> packages/shared/src/cards.ts')
	expect(resolved.stdout).toContain(
		'@demo/shared#buildCard -> packages/shared/src/impl.ts:1:8  function  via packages/shared/src/index.ts -> packages/shared/src/cards.ts',
	)

	const missing = await run(root, [
		'agent',
		'resolve-import',
		'@demo/shared#doesNotExist',
		'--json',
	])
	expect(missing.code).toBe(1)
	expect(JSON.parse(missing.stdout)[0]).toMatchObject({
		status: 'resolved',
		symbol: { status: 'not-found', name: 'doesNotExist' },
	})
}, 30_000)
