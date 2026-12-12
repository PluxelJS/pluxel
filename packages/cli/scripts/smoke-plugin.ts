import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parse } from 'yaml'
import { packLocalPackages } from '../../../scripts/pack-local-packages.mjs'
import {
	isPublishablePackage,
	publishPackageClosure,
	repositoryPackages,
} from '../../../scripts/repository-packages.mjs'

const repositoryRoot = resolve(import.meta.dirname, '../../..')
const repositoryManifest = JSON.parse(
	await readFile(resolve(repositoryRoot, 'package.json'), 'utf8'),
)
const temporaryRoot = await mkdtemp(join(tmpdir(), 'pluxel-cli-plugin-smoke-'))
const tarballRoot = resolve(temporaryRoot, 'tarballs')
const installRoot = resolve(temporaryRoot, 'cli-install')
const scaffoldRoot = resolve(temporaryRoot, 'scaffold')
const pluginRoot = resolve(scaffoldRoot, 'orders')
const publishRoots = ['@pluxel/cli', '@pluxel/core', '@pluxel/rolldown', '@pluxel/test'] as const

try {
	await Promise.all([
		mkdir(tarballRoot, { recursive: true }),
		mkdir(scaffoldRoot, { recursive: true }),
	])
	const publishPackages = publishPackageClosure(repositoryPackages, publishRoots)
	if (!process.env.PLUXEL_RELEASE_TARBALL_DIR) {
		// Multi-package filters add package ordering, which cycles across the framework's dev links.
		for (const name of publishRoots) {
			await runVp(['run', '--concurrency-limit=2', `${name}#compile`], repositoryRoot)
		}
	}

	const packed = await packLocalPackages(
		publishPackages.map((item) => item.manifest.name),
		{ outDir: tarballRoot, includeClosure: false, concurrency: 4 },
	)
	const overrides: Record<string, string> = Object.fromEntries(
		packed.map((item) => [item.name, `file:${item.tarball}`]),
	)

	const cliTarball = overrides['@pluxel/cli']
	if (!cliTarball) throw new Error('Local publish closure did not include @pluxel/cli')
	await installPackedCli(installRoot, cliTarball, overrides)
	await runProcess(
		process.execPath,
		[
			resolve(installRoot, 'node_modules/@pluxel/cli/bin/pluxel.mjs'),
			'new',
			'--template',
			'plugin',
			'--name',
			'@smoke/orders',
			'--no-install',
		],
		scaffoldRoot,
	)

	await assertGeneratedGitIgnore(pluginRoot)
	await assertGeneratedFrameworkVersions(pluginRoot)
	await appendOverrides(resolve(pluginRoot, 'pnpm-workspace.yaml'), overrides)
	await runVp(['install', '--no-frozen-lockfile'], pluginRoot)
	await runVp(['fmt', '--write', 'pnpm-workspace.yaml'], pluginRoot)
	await runVp(['exec', 'pluxel', 'workspace', 'setup'], pluginRoot)
	await runVp(['run', 'verify'], pluginRoot, { CI: '1' })
	await verifyPluginLintPreflightAndFix(pluginRoot)
	await verifyStandalonePluginPack(pluginRoot)
	await verifyCoreOnlyConsumer(overrides)
} finally {
	if (process.env.PLUXEL_KEEP_TEMPLATE_SMOKE) {
		console.info(`CLI plugin smoke workspace kept at ${temporaryRoot}`)
	} else {
		await rm(temporaryRoot, { recursive: true, force: true })
	}
}

async function installPackedCli(
	root: string,
	tarball: string,
	overrides: Record<string, string>,
): Promise<void> {
	await mkdir(root, { recursive: true })
	await writeFile(
		resolve(root, 'package.json'),
		`${JSON.stringify({ name: 'pluxel-cli-smoke', private: true, packageManager: repositoryManifest.packageManager, dependencies: { '@pluxel/cli': tarball } }, null, 2)}\n`,
	)
	await writeFile(
		resolve(root, 'pnpm-workspace.yaml'),
		'packages:\n  - .\nallowBuilds:\n  esbuild: true\n',
	)
	await appendOverrides(resolve(root, 'pnpm-workspace.yaml'), overrides)
	await runVp(['install', '--no-frozen-lockfile'], root)
}

async function appendOverrides(path: string, overrides: Record<string, string>): Promise<void> {
	const source = await readFile(path, 'utf8')
	const lines = Object.entries(overrides)
		.sort(([left], [right]) => left.localeCompare(right))
		.map(([name, specifier]) => `  '${name}': '${specifier}'`)
	const marker = 'overrides:\n'
	const block = `${lines.join('\n')}\n`
	await writeFile(
		path,
		source.includes(marker)
			? source.replace(marker, `${marker}${block}`)
			: `${source.trimEnd()}\n\n${marker}${block}`,
	)
}

async function assertGeneratedGitIgnore(root: string): Promise<void> {
	const contents = await readFile(resolve(root, '.gitignore'), 'utf8')
	if (!contents.includes('node_modules/') || !contents.includes('dist/')) {
		throw new Error('Generated plugin .gitignore is incomplete')
	}
}

async function assertGeneratedFrameworkVersions(root: string): Promise<void> {
	const workspace = parse(await readFile(resolve(root, 'pnpm-workspace.yaml'), 'utf8'))
	const versions = new Map(
		repositoryPackages
			.filter(isPublishablePackage)
			.map(({ manifest }) => [manifest.name, `^${manifest.version}`]),
	)
	const ranges = Object.entries(workspace.catalog ?? {}).filter(([name]) =>
		name.startsWith('@pluxel/'),
	)
	if (ranges.length === 0) throw new Error('Generated plugin is missing its framework catalog')
	for (const [name, range] of ranges) {
		if (range !== versions.get(name))
			throw new Error(`Generated plugin ${name}: expected ${versions.get(name)}, got ${range}`)
	}
}

async function verifyPluginLintPreflightAndFix(plugin: string): Promise<void> {
	const entry = join(plugin, 'src/orders.ts')
	const source = await readFile(entry, 'utf8')
	const broken = source.replace(/^@Plugin\(\)\r?\n/m, '')
	assert.notEqual(broken, source)
	await writeFile(entry, broken)
	await mkdir(join(plugin, 'dist'), { recursive: true })
	const previousOutput = join(plugin, 'dist/previous.txt')
	await writeFile(previousOutput, 'previous build')

	const directPreset = `
import { pluginPackage } from '@pluxel/rolldown'
import { build } from 'vite-plus/pack'
import config from './tsdown.config.ts'
const { bundles } = await build({ ...config, plugins: [config.plugins, pluginPackage()], config: false })
for (const bundle of bundles) await bundle[Symbol.asyncDispose]()
`
	const directBuild = ['exec', 'node', '--input-type=module', '-e', directPreset]
	const missingMarker = /pluxel\/plugin-base-class-requires-plugin-registration/
	await assert.rejects(runVpCapture(['exec', 'pluxel', 'build'], plugin), missingMarker)
	await assert.rejects(runVpCapture(directBuild, plugin), missingMarker)
	assert.equal(await readFile(previousOutput, 'utf8'), 'previous build')
	await runVp(['exec', 'pluxel', 'lint', '--fix'], plugin)
	assert.match(await readFile(entry, 'utf8'), /^@Plugin\(\)/m)
	await runVp(['run', 'check'], plugin)
	await runVp(['exec', 'pluxel', 'build'], plugin)
	await runVp(directBuild, plugin)
	await access(join(plugin, 'dist/index.mjs'))
}

async function verifyStandalonePluginPack(root: string): Promise<void> {
	const output = await runVpCapture(['pm', 'pack', '--json', '--', '--dry-run'], root)
	const manifest = JSON.parse(output) as { files?: Array<{ path?: string }> }
	const files = (manifest.files ?? []).map((file) => file.path).filter(Boolean) as string[]
	for (const required of [
		'dist/index.mjs',
		'dist/index.d.mts',
		'dist/control/index.mjs',
		'dist/control/index.d.mts',
		'dist/control/manifest.json',
		'package.json',
		'README.md',
	]) {
		if (!files.includes(required)) throw new Error(`Standalone plugin pack is missing ${required}`)
	}
	const unexpected = files.filter(
		(file) => file.endsWith('.map') || file.startsWith('src/') || file.startsWith('tests/'),
	)
	if (unexpected.length > 0) {
		throw new Error(`Standalone plugin pack contains development files: ${unexpected.join(', ')}`)
	}
}

async function verifyCoreOnlyConsumer(overrides: Record<string, string>): Promise<void> {
	const root = join(temporaryRoot, 'consumer')
	const pluginTarball = join(tarballRoot, 'orders.tgz')
	const { name } = JSON.parse(await readFile(join(pluginRoot, 'package.json'), 'utf8'))
	await runVpCapture(['pm', 'pack', '--out', pluginTarball], pluginRoot)
	await mkdir(root)
	await writeFile(
		join(root, 'package.json'),
		JSON.stringify({
			private: true,
			type: 'module',
			packageManager: repositoryManifest.packageManager,
			dependencies: { '@pluxel/core': overrides['@pluxel/core'], [name]: `file:${pluginTarball}` },
		}),
	)
	await writeFile(join(root, 'pnpm-workspace.yaml'), 'packages: [.]\n')
	await appendOverrides(join(root, 'pnpm-workspace.yaml'), overrides)
	await runVp(['install', '--prod', '--no-frozen-lockfile'], root)
	const entry = JSON.stringify(`${name}/control`)
	await writeFile(
		join(root, 'consumer.mjs'),
		`import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { OrdersPlugin } from ${entry}
import { readPluginNodeAddressEvidence } from '@pluxel/core/internal/plugin-address-evidence'
const require = createRequire(import.meta.resolve(${entry}))
assert.throws(() => require.resolve('@pluxel/host/package.json'), { code: 'MODULE_NOT_FOUND' })
assert.equal(OrdersPlugin.address().exportName, 'OrdersPlugin')
assert.equal(OrdersPlugin.nodeAddress().variant, 'default')
const fork = OrdersPlugin.nodeAddress('sample')
assert.equal(fork.forkId, 'sample')
assert.equal(readPluginNodeAddressEvidence(fork).kind, 'control')
`,
	)
	await runProcess(process.execPath, ['consumer.mjs'], root)
	await writeFile(
		join(root, 'consumer.mts'),
		`import { OrdersPlugin, type OrdersPluginInstance } from ${entry}
export const fork: 'fork' = OrdersPlugin.nodeAddress('sample').variant
export const message = (plugin: OrdersPluginInstance): string => plugin.message()
// @ts-expect-error Only string fork IDs are accepted by the generated descriptor.
OrdersPlugin.nodeAddress(1)
`,
	)
	await writeFile(
		join(root, 'tsconfig.json'),
		JSON.stringify({
			compilerOptions: {
				strict: true,
				noEmit: true,
				module: 'NodeNext',
				target: 'ES2022',
				skipLibCheck: true,
			},
			files: ['consumer.mts'],
		}),
	)
	await runVp(['exec', 'tsc', '--project', join(root, 'tsconfig.json')], repositoryRoot)
}

async function runVp(
	args: string[],
	cwd: string,
	environment: Record<string, string> = {},
): Promise<void> {
	await runProcess('vp', args, cwd, environment)
}

async function runVpCapture(args: string[], cwd: string): Promise<string> {
	const command = 'vp'
	return await new Promise((accept, reject) => {
		const child = spawn(command, args, {
			cwd,
			stdio: ['ignore', 'pipe', 'pipe'],
			env: process.env,
		})
		let stdout = ''
		let stderr = ''
		child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk))
		child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk))
		child.once('error', reject)
		child.once('exit', (code, signal) => {
			if (code === 0) accept(stdout)
			else reject(new Error(`vp ${args.join(' ')} failed (${signal ?? code}): ${stderr || stdout}`))
		})
	})
}

async function runProcess(
	command: string,
	args: string[],
	cwd: string,
	environment: Record<string, string> = {},
): Promise<void> {
	await new Promise<void>((accept, reject) => {
		const child = spawn(command, args, {
			cwd,
			stdio: ['ignore', 'inherit', 'inherit'],
			env: { ...process.env, ...environment },
		})
		child.once('error', reject)
		child.once('exit', (code, signal) => {
			if (code === 0) accept()
			else reject(new Error(`${command} ${args.join(' ')} failed (${signal ?? code})`))
		})
	})
}
