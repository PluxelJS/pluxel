import { execFile } from 'node:child_process'
import { readFile, symlink, mkdir, writeFile, readdir } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { lintPluginPackage, lintWorkspace } from '@pluxel/rolldown/internal/cli'
import { createDiskFixture } from '@pluxel/test/fixtures'
import { expect, it } from 'vitest'

const exec = promisify(execFile)
const bin = fileURLToPath(new URL('../bin/pluxel.mjs', import.meta.url))
const toolchain = dirname(createRequire(import.meta.url).resolve('@pluxel/rolldown/package.json'))

async function runLintPackage(root: string, fix = false) {
	const logs: string[] = []
	await lintPluginPackage({
		root,
		fix,
		log: (...args) => {
			logs.push(args.map(String).join(' '))
		},
	})
	return logs.join('\n')
}

async function runLintWorkspace(root: string, fix = false) {
	const logs: string[] = []
	const checked = await lintWorkspace(root, fix, (...args) => {
		logs.push(args.map(String).join(' '))
	})
	return { checked, output: logs.join('\n') }
}

it('checks, fixes and rechecks the authored package through the CLI, without building it', async () => {
	const source = `import { BasePlugin, definePluginRef, type PluginInit } from '@pluxel/core'
import { Optional } from '@fixture/extra'
import type { Provided } from '@fixture/optional-install'
import type { Required } from '@fixture/shared'
import { Child } from './child'
const extra = definePluginRef<Optional>()
const provided = definePluginRef<Provided>()
const shared = definePluginRef<Required>()
export class Consumer extends BasePlugin {
	child = this.$use.part(Child)
	init(setup: PluginInit) {
		setup.attachTo(extra, () => {})
		setup.optional(provided)
		setup.optional(shared)
	}
}
`
	const manifest = {
		name: 'consumer',
		type: 'module',
		exports: { '.': { '@pluxel/hmr': './lib/index.ts', default: './dist/index.mjs' } },
		dependencies: { '@pluxel/core': '^1.1.0', '@fixture/shared': 'catalog:plugins', lib: '^1.0.0' },
		optionalDependencies: { '@fixture/optional-install': '~3.1.0' },
		devDependencies: { '@fixture/extra': '~2.1.0', '@fixture/shared': 'link:../shared' },
		peerDependencies: { unrelated: '^3.0.0', '@fixture/optional-install': '^3.0.0' },
		peerDependenciesMeta: {
			'@pluxel/core': { optional: true },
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
		'.gitignore': '/consumer/lib/from-parent.ts\n',
		'consumer/.gitignore': '*.ignored.ts\n!lib/reincluded.ignored.ts\n',
		'consumer/lib/local/.gitignore': '/ignored-here.ts\n',
		'consumer/lib/local/ignored-here.ts': source,
		'consumer/lib/excluded.ignored.ts': source,
		'consumer/lib/reincluded.ignored.ts':
			"import { BasePlugin } from '@pluxel/core'; export class Kept extends BasePlugin {}",
		'consumer/lib/from-parent.ts': source,
		'consumer/lib/deliberate.typecheck.ts': source,
		'consumer/lib/fixture.d.ts': 'export const doesNotParse =',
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
	expect(rules.stdout).toMatch(/plugin-ref-contract.*fix/)
	expect(rules.stdout).toMatch(/plugin-ref-contract.*correctness.*true/)
	expect(rules.stdout).toMatch(/plugin-spec-sync.*correctness.*true.*fix/)
	expect(rules.stdout).toMatch(/app-external-plugins.*correctness.*true.*diagnostic/)
	expect(rules.stdout).toMatch(/app-assembly-contract.*correctness.*true.*diagnostic/)
	expect(rules.stdout).toMatch(/log-canonical-error-prop.*logging.*false/)
	await expect(lint()).rejects.toThrow(/plugin-declaration|plugin-ref-contract/)
	expect(await read('package.json')).toBe(original)
	expect(await read('lib/index.ts')).toBe(source)
	await lint('--fix')
	const fixedSource = await read('lib/index.ts')
	expect(fixedSource).toContain('import type { Optional }')
	expect(fixedSource).toContain('@Plugin()\nexport class Consumer')
	expect(await read('example/index.ts')).toBe(source)
	expect(await readFile(join(tree.path, 'external/index.ts'), 'utf8')).toBe(source)
	expect(await read('output/bundle.js')).not.toContain('@Plugin')
	expect(await read('lib/reincluded.ignored.ts')).toContain('@Plugin()')
	for (const file of [
		'lib/deliberate.typecheck.ts',
		'lib/excluded.ignored.ts',
		'lib/from-parent.ts',
		'lib/local/ignored-here.ts',
	])
		expect(await read(file)).toBe(source)

	const fixed = await read('package.json')
	expect(JSON.parse(fixed)).toEqual({
		...manifest,
		pluxel: {
			artifactRoot: 'output',
			pluginPackages: {
				'@fixture/extra': 'optional',
				'@fixture/optional-install': 'optional',
				'@fixture/shared': 'required',
			},
		},
		dependencies: { lib: '^1.0.0' },
		optionalDependencies: {},
		devDependencies: {
			...manifest.devDependencies,
			'@fixture/optional-install': '~3.1.0',
		},
		peerDependencies: {
			...manifest.peerDependencies,
			'@pluxel/core': '^1.1.0',
			'@fixture/shared': 'catalog:plugins',
			'@fixture/extra': '~2.1.0',
		},
		peerDependenciesMeta: {
			'@fixture/optional-install': { optional: true },
			'@fixture/extra': { optional: true },
			'@fixture/shared': { comment: 'keep me' },
		},
	})
	await lint()
	await runLintPackage(root, true)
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
	await expect(runLintPackage(root, false)).rejects.toThrow(/peerDependencies\.@fixture\/extra/)
	await expect(runLintPackage(root, true)).rejects.toThrow(
		/Declare a compatible peer range explicitly/,
	)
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
		await expect(runLintPackage(root, true)).rejects.toThrow(
			/Declare a compatible peer range explicitly/,
		)
		expect(await read('package.json')).toBe(input)
	}
}, 60_000)

it('validates the required Core peer and control export ownership without evaluating the build config', async () => {
	const canonical = {
		name: 'control-example',
		type: 'module',
		exports: { '.': { '@pluxel/hmr': './src/plugin.ts', default: './dist/index.mjs' } },
		peerDependencies: { '@pluxel/core': '^1.1.0' },
		devDependencies: { '@pluxel/core': '^1.1.0' },
	}
	await using tree = await createDiskFixture({
		'package.json': JSON.stringify(canonical),
		'src/plugin.ts':
			"import { BasePlugin, Plugin } from '@pluxel/core'; @Plugin() export class P extends BasePlugin {}",
	})
	const root = tree.path
	const read = (path: string) => readFile(join(root, path), 'utf8')
	for (const field of ['exports', 'publishConfig.exports']) {
		const collision = { ...canonical.exports, './control': './owned.mjs' }
		const pkg =
			field === 'exports'
				? { ...canonical, exports: collision }
				: { ...canonical, publishConfig: { exports: collision } }
		const input = JSON.stringify(pkg)
		await writeFile(join(root, 'package.json'), input)
		await expect(runLintPackage(root, true)).rejects.toThrow(
			`${field}['./control'] belongs to the author`,
		)
		expect(await read('package.json')).toBe(input)
	}
	// Custom output directories are declared via pluxel.artifactRoot. Lint only reads declarations and never evaluates vite.config.ts.
	await writeFile(
		join(root, 'vite.config.ts'),
		'throw new Error("lint evaluated the build config")',
	)
	const customControl = {
		types: './release/control/index.d.mts',
		import: './release/control/index.mjs',
		default: './release/control/index.mjs',
	}
	const custom = JSON.stringify({
		...canonical,
		pluxel: { artifactRoot: 'release' },
		exports: { ...canonical.exports, './control': customControl },
	})
	await writeFile(join(root, 'package.json'), custom)
	await runLintPackage(root, false)
	expect(await read('package.json')).toBe(custom)
	const invalidMarker = JSON.stringify({
		...canonical,
		pluxel: { control: './author/manifest.json' },
	})
	await writeFile(join(root, 'package.json'), invalidMarker)
	await expect(runLintPackage(root, true)).rejects.toThrow(
		/pluxel.control must name the generated control/,
	)
	expect(await read('package.json')).toBe(invalidMarker)
	const { '@pluxel/core': _peer, ...peers } = canonical.peerDependencies
	const { '@pluxel/core': _install, ...dev } = canonical.devDependencies
	const noCore = JSON.stringify({ ...canonical, peerDependencies: peers, devDependencies: dev })
	await writeFile(join(root, 'package.json'), noCore)
	await expect(runLintPackage(root, true)).rejects.toThrow(/peerDependencies\.@pluxel\/core/)
	expect(await read('package.json')).toBe(noCore)
}, 30_000)

it('discovers public Plugins across actual workspace members and fixes an unmarked re-export', async () => {
	const flawed =
		"import { BasePlugin as Base } from '@pluxel/core'; export class Missing extends Base {}"
	const pkg = {
		name: 'provider',
		type: 'module',
		exports: { '.': { '@pluxel/hmr': './lib/index.ts', default: './dist/index.mjs' } },
		devDependencies: { '@pluxel/core': '^1.0.0' },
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
	await expect(lint()).rejects.toThrow(/plugin-declaration/)
	const repaired = await lint('--fix')
	expect(repaired.stdout).toContain('Verified 1 package')
	const verifiedAfterFix = await runLintWorkspace(tree.path, false)
	expect(verifiedAfterFix.checked).toBe(1)
	expect(await readFile(join(tree.path, 'features/enabled/lib/plugin.ts'), 'utf8')).toContain(
		'@Plugin()',
	)
	const fixed = JSON.parse(await readFile(join(tree.path, 'features/enabled/package.json'), 'utf8'))
	expect(fixed.peerDependencies).toEqual({ '@pluxel/core': '^1.0.0' })
	for (const path of [
		'lib/unpublished.ts',
		'features/disabled/lib/index.ts',
		'features/enabled/generated-output/bundle.ts',
	])
		expect(await readFile(join(tree.path, path), 'utf8')).toBe(flawed)
	await writeFile(join(tree.path, 'pnpm-workspace.yaml'), "packages: ['lib', 'bundle']")
	const verifiedEmpty = await runLintWorkspace(tree.path, true)
	expect(verifiedEmpty.checked).toBe(0)
}, 60_000)

it('checks and repairs application packages using their lint groups', async () => {
	const logging = "logger.error('failed', { reason: error })\n"
	const unregistered =
		"import { BasePlugin } from '@pluxel/core'; export class Missing extends BasePlugin {}\n"
	const host = JSON.stringify({
		name: 'host-app',
		dependencies: { '@pluxel/host': '^1.1.0' },
		pluxel: { control: './app-owned-control.json', artifactRoot: 'output' },
	})
	const optOut = JSON.stringify({
		name: 'opt-out-app',
		devDependencies: { '@pluxel/core': '^1.1.0' },
		pluxel: { lint: { logging: false } },
	})
	await using tree = await createDiskFixture({
		'package.json': JSON.stringify({ name: 'example', private: true }),
		'pnpm-workspace.yaml': "packages: ['applications/*', 'framework']",
		'applications/host/package.json': host,
		'applications/host/app.ts': logging,
		'applications/host/output/generated.ts': unregistered,
		'applications/opt-out/package.json': optOut,
		'applications/opt-out/app.ts': unregistered + logging,
		'framework/package.json': JSON.stringify({
			name: '@pluxel/framework-fixture',
			dependencies: { '@pluxel/core': '^1.1.0' },
			exports: { '.': { '@pluxel/source': './index.ts' } },
		}),
		'framework/index.ts': logging,
	})
	const hostSource = join(tree.path, 'applications/host/app.ts')
	const optOutSource = join(tree.path, 'applications/opt-out/app.ts')

	await expect(runLintWorkspace(tree.path, false)).rejects.toThrow(
		/host[\\/]app\.ts.*log-canonical-error-prop[\s\S]*opt-out[\\/]app\.ts.*plugin-declaration/,
	)
	expect(await readFile(hostSource, 'utf8')).toBe(logging)
	const { checked } = await runLintWorkspace(tree.path, true)
	expect(checked).toBe(2)
	expect(await readFile(hostSource, 'utf8')).toBe("logger.error('failed', { error: error })\n")
	const fixedOptOut = await readFile(optOutSource, 'utf8')
	expect(fixedOptOut).toContain('@Plugin()')
	expect(fixedOptOut).toContain(logging)
	expect(await readFile(join(tree.path, 'applications/host/package.json'), 'utf8')).toBe(host)
	expect(await readFile(join(tree.path, 'applications/opt-out/package.json'), 'utf8')).toBe(optOut)
	expect(await readFile(join(tree.path, 'framework/index.ts'), 'utf8')).toBe(logging)
	await runLintWorkspace(tree.path, false)

	await writeFile(hostSource, '// oxlint-disable\n' + logging)
	await expect(runLintWorkspace(tree.path, false)).rejects.toThrow(/log-canonical-error-prop/)
}, 30_000)

it('repairs canonical i18n imports together with dependency declarations only on explicit request', async () => {
	const imports: Record<string, unknown> = {
		'#i18n': { default: './bridge.js' },
		'#i18n/messages': null,
		'#i18n/*': './custom/*.js',
		'#keep': './internal.js',
	}
	const manifest = {
		name: 'localized',
		type: 'module',
		exports: { '.': { '@pluxel/hmr': './plugin.ts', default: './dist/index.mjs' } },
		imports,
		devDependencies: { '@pluxel/core': '^1.1.0' },
	}
	const original = JSON.stringify(manifest, null, 2)
	const plugin =
		"import { BasePlugin, Plugin } from '@pluxel/core'; @Plugin() export class P extends BasePlugin {}"
	const source = `import { m } from '#i18n/messages'; export const messages = m; ${plugin}`
	await using tree = await createDiskFixture({
		'package.json': original,
		'project.inlang/settings.json': '{}',
		'plugin.ts': source,
	})
	const root = tree.path
	const file = join(root, 'package.json')
	await expect(runLintPackage(root, false)).rejects.toThrow('imports["#i18n/*"]')
	expect(await readFile(file, 'utf8')).toBe(original)
	const output = await runLintPackage(root, true)
	expect(output).toContain('- package.json["imports"]["#i18n/*"]')
	expect(output).toContain('+ package.json["imports"]["#i18n/messages"]')
	expect(output).toContain('+ package.json["peerDependencies"]["@pluxel/core"]')
	const canonical = await readFile(file, 'utf8')
	expect(JSON.parse(canonical)).toEqual({
		...manifest,
		imports: {
			'#i18n': './.pluxel/i18n/index.js',
			'#i18n/messages': './.pluxel/i18n/messages.js',
			'#keep': './internal.js',
		},
		peerDependencies: { '@pluxel/core': '^1.1.0' },
	})
	await runLintPackage(root, false)
	await runLintPackage(root, true)
	expect(await readFile(file, 'utf8')).toBe(canonical)
	expect(await readdir(root)).not.toContain('.pluxel')

	await writeFile(join(root, 'plugin.ts'), source.replace('#i18n/messages', '#i18n/unsupported'))
	await writeFile(join(root, 'project.inlang/paraglide.config.cts'), '')
	await expect(runLintPackage(root, true)).rejects.toThrow(
		/Unsupported i18n import[\s\S]*paraglide\.config\.cts/,
	)
	expect(await readFile(file, 'utf8')).toBe(canonical)

	await tree.fsp.rm(tree.getPath('project.inlang'), { recursive: true })
	await writeFile(join(root, 'plugin.ts'), source)
	await expect(runLintPackage(root, true)).rejects.toThrow('settings.json')
	expect(await readFile(file, 'utf8')).toBe(canonical)
	await writeFile(
		join(root, 'plugin.ts'),
		`export type Messages = typeof import('#i18n/messages'); ${plugin}`,
	)
	await expect(runLintPackage(root, true)).rejects.toThrow('settings.json')
	expect(await readFile(file, 'utf8')).toBe(canonical)
	for (const declaration of [
		"export * from '#i18n/messages'",
		"import messages = require('#i18n/messages')",
		'void import(`#i18n/messages`)',
		'void require(`#i18n/messages`)',
		"void require('\\x23i18n/messages')",
	]) {
		await writeFile(join(root, 'plugin.ts'), declaration + '; ' + plugin)
		await expect(runLintPackage(root, false)).rejects.toThrow('settings.json')
	}
	await writeFile(join(root, 'plugin.ts'), 'void import(`#i18n/${name}`); ' + plugin)
	await runLintPackage(root, true)
	expect(JSON.parse(await readFile(file, 'utf8')).imports).toEqual({ '#keep': './internal.js' })
}, 30_000)

it('passes through plugin-spec-sync --fix (including cross-file configured Parts) and app-external-plugins diagnostics', async () => {
	const pluginSource = `import { BasePlugin, Plugin, PluginPart } from '@pluxel/core'
import * as v from 'valibot'
import { CachePart } from './cache-part'

class LocalPart extends PluginPart {
	private readonly nestedCache = this.$use.part(CachePart)
}

@Plugin()
export class NestedPlugin extends BasePlugin {
	private readonly local = this.$use.part(LocalPart)
}

const CounterConfig = v.object({
	step: v.optional(v.number(), 1),
})

@Plugin()
export class CounterPlugin extends BasePlugin {
	private readonly config = this.$use.config(CounterConfig)
	private readonly cache = this.$use.part(CachePart)
}
`
	const partSource = `import { PluginPart } from '@pluxel/core'
import * as v from 'valibot'

const CacheConfig = v.object({
	ttlSeconds: v.optional(v.number(), 60),
})

export class CachePart extends PluginPart {
	declare static readonly $spec: typeof CacheConfig
	private readonly config = this.$use.config(CacheConfig)
}
`
	const appSource = `import { defineHostApplication } from '@pluxel/host'
import { DynamicPlugin } from '@acme/dynamic-plugin'

export default defineHostApplication(() => ({
	externalPlugins: [{ target: DynamicPlugin, autoStart: true }],
}))
`
	await using tree = await createDiskFixture({
		'package.json': JSON.stringify({ name: 'spec-and-external-workspace', private: true }),
		'pnpm-workspace.yaml': "packages: ['plugins/*', 'apps/*']",
		'plugins/counter/package.json': JSON.stringify({
			name: '@fixture/counter',
			type: 'module',
			exports: { '.': { '@pluxel/hmr': './src/index.ts', default: './dist/index.mjs' } },
			peerDependencies: { '@pluxel/core': '^1.1.0' },
			devDependencies: { '@pluxel/core': '^1.1.0' },
		}),
		'plugins/counter/src/index.ts': pluginSource,
		'plugins/counter/src/cache-part.ts': partSource,
		'apps/web/package.json': JSON.stringify({
			name: '@fixture/web',
			type: 'module',
			dependencies: { '@pluxel/host': '^1.1.0' },
		}),
		'apps/web/app.ts': appSource,
	})
	const scope = join(tree.path, 'node_modules/@pluxel')
	await mkdir(scope, { recursive: true })
	await symlink(toolchain, join(scope, 'rolldown'))

	const counterRoot = join(tree.path, 'plugins/counter')
	const counterFile = join(counterRoot, 'src/index.ts')
	// A missing cross-file Part must not cause --fix to replace the author's schema type.
	const handwritten = pluginSource.replace(
		'private readonly config = this.$use.config(CounterConfig)',
		'declare static readonly $spec: WrongSchema\n\tprivate readonly config = this.$use.config(CounterConfig)',
	)
	await writeFile(counterFile, handwritten)
	await expect(
		exec(process.execPath, [bin, 'lint', '--root', counterRoot, '--fix'], { cwd: tree.path }),
	).rejects.toThrow(/typeof CounterConfig/)
	expect(await readFile(counterFile, 'utf8')).toBe(handwritten)
	await writeFile(counterFile, pluginSource)

	await expect(
		exec(process.execPath, [bin, 'lint', '--root', counterRoot], { cwd: tree.path }),
	).rejects.toThrow(/pluxel\/plugin-spec-sync/)
	await exec(process.execPath, [bin, 'lint', '--root', counterRoot, '--fix'], { cwd: tree.path })
	const fixedCounter = await readFile(counterFile, 'utf8')
	expect(fixedCounter).toContain('readonly nestedCache: typeof CachePart')
	expect(fixedCounter).toContain('readonly local: typeof LocalPart')
	expect(fixedCounter).not.toContain('PLUXEL_SPEC')
	expect(fixedCounter).toContain(
		'declare static readonly $spec: { readonly config: typeof CounterConfig; readonly parts: { readonly cache: typeof CachePart } }',
	)
	await exec(process.execPath, [bin, 'lint', '--root', counterRoot], { cwd: tree.path })
	await exec(process.execPath, [bin, 'lint', '--root', counterRoot, '--fix'], { cwd: tree.path })
	expect(await readFile(counterFile, 'utf8')).toBe(fixedCounter)

	await expect(
		exec(process.execPath, [bin, 'lint', '--workspace', '--scope', 'applications'], {
			cwd: tree.path,
		}),
	).rejects.toThrow(/pluxel\/app-external-plugins/)
}, 60_000)
