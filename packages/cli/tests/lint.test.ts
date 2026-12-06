import { execFile } from 'node:child_process'
import { readFile, symlink, mkdir, writeFile, readdir } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { createDiskFixture } from '@pluxel/test/fixtures'
import { expect, it } from 'vitest'

const exec = promisify(execFile)
const bin = fileURLToPath(new URL('../bin/pluxel.mjs', import.meta.url))
const toolchain = dirname(createRequire(import.meta.url).resolve('@pluxel/rolldown/package.json'))

it('checks, fixes and rechecks the authored package through the CLI, without building it', async () => {
	const source = `import { BasePlugin, definePluginRef } from '@pluxel/core'
import { Optional } from '@fixture/extra'
import type { Provided } from '@fixture/optional-install'
import type { Required } from '@fixture/shared'
import { Child } from './child'
const extra = definePluginRef<Optional>()
const provided = definePluginRef<Provided>()
const shared = definePluginRef<Required>()
export class Consumer extends BasePlugin {
	child = this.parts.use(Child)
	init() {
		this.plugins.attachTo(extra, () => {})
		this.plugins.optional(provided)
		this.plugins.optional(shared)
	}
}
`
	const manifest = {
		name: 'consumer',
		type: 'module',
		exports: { '.': { '@pluxel/hmr': './lib/index.ts', default: './dist/index.mjs' } },
		dependencies: { '@pluxel/host': '^1.1.0', '@fixture/shared': 'catalog:plugins', lib: '^1.0.0' },
		optionalDependencies: { '@fixture/optional-install': '~3.1.0' },
		devDependencies: { '@fixture/extra': '~2.1.0', '@fixture/shared': 'link:../shared' },
		peerDependencies: { unrelated: '^3.0.0', '@fixture/optional-install': '^3.0.0' },
		peerDependenciesMeta: {
			'@pluxel/host': { optional: true },
			'@fixture/shared': { optional: true, comment: 'keep me' },
		},
		pluxel: { artifactRoot: 'output', pluginPackages: { stale: 'required' } },
	}
	const original = JSON.stringify(manifest, null, 2) + '\n'
	await using tree = await createDiskFixture({
		'consumer/package.json': original,
		'consumer/lib/index.ts': source,
		'consumer/lib/child.ts': `import { PluginPart } from '@pluxel/core'
import { Required } from '@fixture/shared'
export class Child extends PluginPart { constructor(readonly dep: Required) { super() } }
`,
		'consumer/example/package.json': '{}',
		'consumer/example/index.ts': source,
		'external/index.ts': source,
		'consumer/output/bundle.js':
			'import { BasePlugin } from "@pluxel/core"; class Generated extends BasePlugin {}',
	})
	const root = join(tree.path, 'consumer')
	const scope = join(root, 'node_modules/@pluxel')
	await mkdir(scope, { recursive: true })
	await symlink(toolchain, join(scope, 'rolldown'))
	await symlink(join(tree.path, 'external'), join(root, 'lib/[linked]'), 'dir')
	await symlink(join(tree.path, 'external/index.ts'), join(root, 'lib/borrowed.ts'), 'file')
	const lint = (...args: string[]) =>
		exec(process.execPath, [bin, 'lint', '--root', 'consumer', ...args], { cwd: tree.path })
	const read = (path: string) => readFile(join(root, path), 'utf8')
	const rules = await lint('--rules')
	expect(rules.stdout).toMatch(/plugin-optional-type-import.*fix/)
	await expect(lint()).rejects.toThrow(
		/plugin-base-class-requires-plugin-registration|plugin-optional-type-import/,
	)
	expect(await read('package.json')).toBe(original)
	expect(await read('lib/index.ts')).toBe(source)
	await lint('--fix')
	const fixedSource = await read('lib/index.ts')
	expect(fixedSource).toContain('import type { Optional }')
	expect(fixedSource).toContain('@Plugin()\nexport class Consumer')
	expect(await read('example/index.ts')).toBe(source)
	expect(await readFile(join(tree.path, 'external/index.ts'), 'utf8')).toBe(source)
	expect(await read('output/bundle.js')).not.toContain('@Plugin')
	const fixed = await read('package.json')
	expect(JSON.parse(fixed)).toEqual({
		...manifest,
		dependencies: { lib: '^1.0.0' },
		optionalDependencies: {},
		devDependencies: {
			...manifest.devDependencies,
			'@fixture/optional-install': '~3.1.0',
			'@pluxel/host': '^1.1.0',
		},
		peerDependencies: {
			...manifest.peerDependencies,
			'@pluxel/host': '^1.1.0',
			'@fixture/shared': 'catalog:plugins',
			'@fixture/extra': '~2.1.0',
		},
		peerDependenciesMeta: {
			'@pluxel/host': { optional: true },
			'@fixture/optional-install': { optional: true },
			'@fixture/extra': { optional: true },
			'@fixture/shared': { comment: 'keep me' },
		},
	})
	await lint()
	await lint('--fix')
	expect(await read('package.json')).toBe(fixed)
	expect(await read('lib/index.ts')).toBe(fixedSource)
	expect(await readdir(root)).not.toContain('dist')

	// A local development link alone cannot establish a published compatibility range.
	const ambiguous = JSON.stringify(
		{
			...manifest,
			devDependencies: { ...manifest.devDependencies, '@fixture/extra': 'link:../extra' },
		},
		null,
		2,
	)
	await writeFile(join(root, 'package.json'), ambiguous)
	await expect(lint()).rejects.toThrow(/peerDependencies\.@fixture\/extra/)
	await expect(lint('--fix')).rejects.toThrow(/Declare a compatible peer range explicitly/)
	expect(await read('package.json')).toBe(ambiguous)

	for (const invalid of [
		{
			...manifest,
			peerDependencies: { ...manifest.peerDependencies, '@fixture/extra': 'file:../extra' },
		},
		{
			...manifest,
			optionalDependencies: { ...manifest.optionalDependencies, '@fixture/shared': '^4.0.0' },
		},
	]) {
		const input = JSON.stringify(invalid)
		await writeFile(join(root, 'package.json'), input)
		await expect(lint('--fix')).rejects.toThrow(/Declare a compatible peer range explicitly/)
		expect(await read('package.json')).toBe(input)
	}
}, 60_000)

it('validates Host peers and control export ownership without evaluating the build config', async () => {
	const canonical = {
		name: 'control-example',
		type: 'module',
		exports: { '.': { '@pluxel/hmr': './src/plugin.ts', default: './dist/index.mjs' } },
		peerDependencies: { '@pluxel/host': '^1.1.0' },
		devDependencies: { '@pluxel/host': '^1.1.0' },
	}
	await using tree = await createDiskFixture({
		'package.json': JSON.stringify(canonical),
		'src/plugin.ts':
			"import { BasePlugin, Plugin } from '@pluxel/core'; @Plugin() export class P extends BasePlugin {}",
	})
	const root = tree.path
	const scope = join(root, 'node_modules/@pluxel')
	await mkdir(scope, { recursive: true })
	await symlink(toolchain, join(scope, 'rolldown'))
	const lint = (...args: string[]) => exec(process.execPath, [bin, 'lint', ...args], { cwd: root })
	const read = (path: string) => readFile(join(root, path), 'utf8')
	for (const field of ['exports', 'publishConfig.exports']) {
		const collision = { ...canonical.exports, './control': './owned.mjs' }
		const pkg =
			field === 'exports'
				? { ...canonical, exports: collision }
				: { ...canonical, publishConfig: { exports: collision } }
		const input = JSON.stringify(pkg)
		await writeFile(join(root, 'package.json'), input)
		await expect(lint('--fix')).rejects.toThrow(`${field}['./control'] belongs to the author`)
		expect(await read('package.json')).toBe(input)
	}
	// The output directory can come from executable build configuration. Lint only reads declarations.
	await writeFile(
		join(root, 'tsdown.config.mjs'),
		'throw new Error("lint evaluated the build config")',
	)
	const customControl = {
		types: './release/control/index.d.mts',
		import: './release/control/index.mjs',
		default: './release/control/index.mjs',
	}
	const custom = JSON.stringify({
		...canonical,
		exports: { ...canonical.exports, './control': customControl },
	})
	await writeFile(join(root, 'package.json'), custom)
	await lint()
	expect(await read('package.json')).toBe(custom)
	const invalidMarker = JSON.stringify({
		...canonical,
		pluxel: { control: './author/manifest.json' },
	})
	await writeFile(join(root, 'package.json'), invalidMarker)
	await expect(lint('--fix')).rejects.toThrow(/pluxel.control must name the generated control/)
	expect(await read('package.json')).toBe(invalidMarker)
	const { '@pluxel/host': _peer, ...peers } = canonical.peerDependencies
	const { '@pluxel/host': _install, ...dev } = canonical.devDependencies
	const noHost = JSON.stringify({ ...canonical, peerDependencies: peers, devDependencies: dev })
	await writeFile(join(root, 'package.json'), noHost)
	await expect(lint('--fix')).rejects.toThrow(/peerDependencies\.@pluxel\/host/)
	expect(await read('package.json')).toBe(noHost)
}, 60_000)

it('discovers public Plugins across actual workspace members and fixes an unmarked re-export', async () => {
	const flawed =
		"import { BasePlugin as Base } from '@pluxel/core'; export class Missing extends Base {}"
	const pkg = {
		name: 'provider',
		type: 'module',
		exports: { '.': { '@pluxel/hmr': './lib/index.ts', default: './dist/index.mjs' } },
		devDependencies: { '@pluxel/host': '^1.0.0' },
	}
	await using tree = await createDiskFixture({
		'package.json': JSON.stringify({ name: 'app', private: true }),
		'pnpm-workspace.yaml': "packages: ['features/*', 'lib', 'bundle', '!features/disabled']",
		'features/enabled/package.json': JSON.stringify(pkg),
		'features/enabled/lib/index.ts': "export { Missing as Public } from './plugin'",
		'features/enabled/lib/plugin.ts': flawed,
		'features/disabled/package.json': JSON.stringify({ ...pkg, name: 'disabled' }),
		'features/disabled/lib/index.ts': flawed,
		'lib/package.json': JSON.stringify({ name: 'lib', exports: { '.': './public.ts' } }),
		'lib/public.ts': "export { Missing } from './unpublished'",
		'lib/unpublished.ts': flawed,
		'features/enabled/.gitignore': '/generated-output/\n',
		'features/enabled/generated-output/bundle.ts': flawed,
		'bundle/package.json': JSON.stringify({
			name: 'bundle',
			pluxel: { control: './dist/control/manifest.json' },
			exports: { '.': './dist/not-built.mjs' },
		}),
	})
	const scope = join(tree.path, 'node_modules/@pluxel')
	await mkdir(scope, { recursive: true })
	await symlink(toolchain, join(scope, 'rolldown'))
	const lint = (...args: string[]) =>
		exec(process.execPath, [bin, 'lint', '--workspace', ...args], { cwd: tree.path })
	await expect(lint()).rejects.toThrow(/plugin-base-class-requires-plugin-registration/)
	const repaired = await lint('--fix')
	expect(repaired.stdout).toContain('Verified 1 Plugin package')
	const clean = await lint()
	expect(clean.stdout).toContain('Verified 1 Plugin package')
	expect(await readFile(join(tree.path, 'features/enabled/lib/plugin.ts'), 'utf8')).toContain(
		'@Plugin()',
	)
	const fixed = JSON.parse(await readFile(join(tree.path, 'features/enabled/package.json'), 'utf8'))
	expect(fixed.peerDependencies).toEqual({ '@pluxel/host': '^1.0.0' })
	for (const path of [
		'lib/unpublished.ts',
		'features/disabled/lib/index.ts',
		'features/enabled/generated-output/bundle.ts',
	])
		expect(await readFile(join(tree.path, path), 'utf8')).toBe(flawed)
	await writeFile(join(tree.path, 'pnpm-workspace.yaml'), "packages: ['lib', 'bundle']")
	const empty = await lint('--fix')
	expect(empty.stdout).toContain('Verified 0 Plugin packages')
}, 60000)
