import { execFile } from 'node:child_process'
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { pluginPackage } from '@pluxel/rolldown'
import { lintPluginPackage } from '@pluxel/rolldown/internal/cli'
import { createDiskFixture } from '@pluxel/test/fixtures'
import { build, type UserConfig } from 'vite-plus/pack'
import { expect, it } from 'vitest'

const exec = promisify(execFile)
const bin = fileURLToPath(new URL('../bin/pluxel.mjs', import.meta.url))
const require = createRequire(import.meta.url)
const toolchainRequire = createRequire(require.resolve('@pluxel/rolldown/package.json'))
const manifest = {
	name: 'fixture-targets',
	version: '1.0.0',
	type: 'module',
	exports: { '.': { '@pluxel/hmr': './src/index.ts', default: './dist/index.mjs' } },
	peerDependencies: { '@pluxel/core': '*' },
}
const plugin = `import { BasePlugin, Plugin } from '@pluxel/core'
@Plugin() export class Fixture extends BasePlugin {}`

async function createPluginFixture(files: Record<string, string> = {}) {
	const fixture = await createDiskFixture({
		'package.json': JSON.stringify(manifest, null, 2) + '\n',
		'src/index.ts': plugin,
		...files,
	})
	const scope = join(fixture.path, 'node_modules/@pluxel')
	await mkdir(scope, { recursive: true })
	for (const name of ['core', 'rolldown'])
		await symlink(
			dirname(toolchainRequire.resolve(`@pluxel/${name}/package.json`)),
			join(scope, name),
		)
	const env = { ...process.env }
	delete env.NODE_OPTIONS
	delete env.NODE_PATH
	return Object.assign(fixture, {
		cli: (...args: string[]) => exec(process.execPath, [bin, ...args], { cwd: fixture.path, env }),
		pack: async (config: UserConfig = {}) => {
			const logs: string[] = []
			const result = await build({
				config: false,
				report: false,
				logLevel: 'silent',
				cwd: fixture.path,
				entry: 'src/index.ts',
				dts: false,
				minify: false,
				...config,
				plugins: [
					...(Array.isArray(config.plugins)
						? config.plugins
						: config.plugins
							? [config.plugins]
							: []),
					pluginPackage({
						root: fixture.path,
						log: (...args) => {
							logs.push(args.map(String).join(' '))
						},
					}),
				],
			})
			await Promise.all(result.bundles.map((bundle) => bundle[Symbol.asyncDispose]()))
			return { stdout: logs.join('\n') }
		},
		lintInProcess: async (fix = false) => {
			const logs: string[] = []
			await lintPluginPackage({
				root: fixture.path,
				fix,
				log: (...args) => {
					logs.push(args.map(String).join(' '))
				},
			})
			return logs.join('\n')
		},
		read: (file: string) => readFile(join(fixture.path, file), 'utf8'),
		write: (file: string, contents: string) => writeFile(join(fixture.path, file), contents),
	})
}

it('lint and build share the cold source graph, only lint --fix writes inferred targets, and build audits generated imports', async () => {
	await using fixture = await createPluginFixture({
		'src/index.ts': `${plugin}\nexport {join} from './platform'`,
		'src/platform.ts': "export {join} from 'node:path'",
	})
	const { read, cli, pack, write } = fixture
	const original = await read('package.json')
	const evidence =
		/Declare pluxel\.targets: \["node"\][\s\S]*src\/index\.ts → src\/platform\.ts → node:path/
	await expect(cli('lint')).rejects.toThrow(evidence)
	await expect(read('dist/index.mjs')).rejects.toMatchObject({ code: 'ENOENT' })
	await expect(pack()).rejects.toThrow(evidence)
	expect(await read('package.json')).toBe(original)
	const change = await cli('lint', '--fix')
	expect(change.stdout).toContain('+ package.json["pluxel"]["targets"] = ["node"]')
	const repaired = await read('package.json')
	expect(JSON.parse(repaired).pluxel.targets).toEqual(['node'])
	await pack()
	expect(await read('package.json')).toBe(repaired)

	await write('src/platform.ts', "export const join = () => import('node:path')")
	await write('package.json', original)
	const lintResult = await cli('lint')
	expect(lintResult.stdout).toContain('Warning: guard the dynamic Node builtin')
	const buildResult = await pack()
	expect(buildResult.stdout).toContain('Warning: guard the dynamic Node builtin')
	expect(await read('package.json')).toBe(original)

	await write('src/index.ts', plugin)
	for (const injected of ["import 'node:crypto';", "require('node:crypto');"]) {
		await expect(
			pack({
				plugins: [
					{
						name: 'fixture-generated-import',
						renderChunk(code) {
							return `${code}\n${injected}`
						},
					},
				],
			}),
		).rejects.toThrow(/Generated output requires pluxel\.targets[\s\S]+index\.mjs → node:crypto/)
		expect(await read('package.json')).toBe(original)
	}
}, 90_000)

it('infers conditional export subsets, preserves authored target advisories, and accepts portable conditions', async () => {
	await using fixture = await createPluginFixture({
		'package.json': JSON.stringify(
			{ ...manifest, dependencies: { conditional: '1.0.0' } },
			null,
			2,
		),
		'src/index.ts': `${plugin}\nexport {value} from 'conditional'`,
		'node_modules/conditional/package.json': '{}',
		'node_modules/conditional/index.d.ts': 'export const value: string',
		'node_modules/conditional/node.mjs': "import 'node:crypto'; export const value = 'node'",
		'node_modules/conditional/edge.mjs':
			"import 'cloudflare:workers'; export const value = 'cloudflare'",
		'node_modules/conditional/web.mjs': "export const value = 'web'",
	})
	const { lintInProcess, read, write } = fixture
	const original = await read('package.json')
	const library = 'node_modules/conditional/package.json'
	for (const [exports, targets] of [
		[{ workerd: './edge.mjs', node: './node.mjs' }, ['node', 'cloudflare']],
		[{ browser: './web.mjs', default: './node.mjs' }, ['node', 'embedded']],
	] as const) {
		await write(library, JSON.stringify({ exports: { types: './index.d.ts', ...exports } }))
		await write('package.json', original)
		const value = JSON.stringify(targets)
		await expect(lintInProcess(false)).rejects.toThrow(`Declare pluxel.targets: ${value}`)
		expect(await read('package.json')).toBe(original)
		await lintInProcess(true)
		expect(JSON.parse(await read('package.json')).pluxel.targets).toEqual(targets)
		await lintInProcess(false)
	}
	await write(
		library,
		JSON.stringify({
			exports: {
				types: './index.d.ts',
				node: './node.mjs',
				workerd: './edge.mjs',
				default: './web.mjs',
			},
		}),
	)
	await write('package.json', original)
	await lintInProcess(true)
	expect(await read('package.json')).toBe(original)

	const authored =
		JSON.stringify(
			{ ...manifest, pluxel: { targets: ['node', 'cloudflare', 'embedded'] } },
			null,
			3,
		) + '\n'
	await write('src/index.ts', `${plugin}\nexport {join} from './platform'`)
	await write('src/platform.ts', "export {join} from 'node:path'")
	await write('package.json', authored)
	const advisoryOutput = await lintInProcess(true)
	expect(advisoryOutput).toContain('Verify nodejs_compat')
	expect(advisoryOutput).toContain('each supported embedded engine')
	expect(await read('package.json')).toBe(authored)
}, 30_000)

it('rejects incompatible or invalid declarations without editing them and aggregates manifest errors', async () => {
	await using fixture = await createPluginFixture({ 'src/addon.node': '' })
	const { lintInProcess, read, write } = fixture
	for (const [targets, code, diagnostic] of [
		[[], '', /non-empty array/],
		[['node', 'node'], '', /unique targets/],
		[['deno'], '', /unique targets/],
		[null, '', /non-empty array/],
		[
			['node', 'embedded'],
			"import './addon.node'",
			/embedded \(native\): src\/index.ts → \.\/addon.node/,
		],
		[['node', 'cloudflare'], "import './addon.node'", /cloudflare \(native\)/],
		[['node'], "import 'cloudflare:workers'", /node \(cloudflare-builtin\)/],
		[undefined, "import 'node:fs'; import 'cloudflare:workers'", /no compatible target/],
	] as const) {
		const authored = JSON.stringify({ ...manifest, pluxel: { targets } }, null, 2)
		await write('package.json', authored)
		await write('src/index.ts', `${plugin}\n${code}`)
		await expect(lintInProcess(true)).rejects.toThrow(diagnostic)
		expect(await read('package.json')).toBe(authored)
	}

	// Invalid pluxel.targets aggregates with other manifest issues instead of aborting early.
	const combined = JSON.stringify(
		{ ...manifest, peerDependencies: {}, pluxel: { targets: [] } },
		null,
		2,
	)
	await write('package.json', combined)
	await write('src/index.ts', plugin)
	await expect(lintInProcess(false)).rejects.toThrow(
		/peerDependencies\.@pluxel\/core[\s\S]*pluxel\.targets must be a non-empty array/,
	)
	expect(await read('package.json')).toBe(combined)
}, 30_000)
