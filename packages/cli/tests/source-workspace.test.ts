import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import {
	lstat,
	mkdtemp,
	mkdir,
	readFile,
	readdir,
	readlink,
	realpath,
	rm,
	symlink,
	writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { createRequire } from 'node:module'
import { resolve } from 'pathe'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
	normalizeRepositoryIdentity,
	parseSourceProjectConfig,
	readSourceCheckoutRegistry,
} from '../src/source/config'
import {
	applicationSourceHook,
	buildSourceWorkspace,
	createPnpmInvocation,
	sourceChildEnvironment,
	createSourceBuildArgs,
	createSourceInstallArgs,
	diagnoseSourceWorkspacePlan,
	ensureSourcePnpmfileBootstrap,
	materializeSourceOverrides,
	removeStaleArchiveNodeModules,
	selectSourceBuildTargets,
	writeSourcePnpmfile,
} from '../src/source/execution'
import {
	createSourceWorkspacePlan,
	type ResolvedSourceCheckout,
	sourceCheckoutInstallOverrides,
	verifySourceSingletons,
} from '../src/source/plan'
import { registerSourceCheckout } from '../src/source/registry'
import { scanSourceWorkspace, sourcePackageNeedsBuild } from '../src/source/workspace'

vi.mock('node:fs/promises', async (original) => {
	const actual = await original<typeof import('node:fs/promises')>()
	return { ...actual, readdir: vi.fn(actual.readdir) }
})

const cliCheckout = vi.hoisted(() => ({ path: '' }))
const coreRepository = 'https://github.com/PluxelJS/pluxel'
vi.mock('../src/source/registry', async (original) => ({
	...(await original<typeof import('../src/source/registry')>()),
	discoverCliCheckout: () => (cliCheckout.path ? { [coreRepository]: cliCheckout.path } : {}),
}))

const temporaryRoots: string[] = []

afterEach(async () => {
	cliCheckout.path = ''
	await Promise.all(
		temporaryRoots.splice(0).map((path) => rm(path, { recursive: true, force: true })),
	)
})

describe('source workspace configuration', () => {
	it('normalizes common Git remote forms to one stable identity', () => {
		expect(normalizeRepositoryIdentity('git@github.com:PluxelJS/pluxel.git')).toBe(
			'https://github.com/PluxelJS/pluxel',
		)
		expect(normalizeRepositoryIdentity('git+https://github.com/PluxelJS/pluxel/')).toBe(
			'https://github.com/PluxelJS/pluxel',
		)
		expect(normalizeRepositoryIdentity('ssh://git@git.example.com:8443/acme/repo.git')).toBe(
			'https://git.example.com:8443/acme/repo',
		)
	})

	it('parses JSONC strictly and rejects duplicate semantic sources', () => {
		expect(
			parseSourceProjectConfig(`{
				// machine paths deliberately do not belong here
				"version": 1,
				"sources": ["https://github.com/PluxelJS/pluxel.git"],
			}`),
		).toEqual({
			version: 1,
			sources: ['https://github.com/PluxelJS/pluxel'],
			singletons: [],
		})
		expect(() =>
			parseSourceProjectConfig(
				'{"version":1,"sources":["git@github.com:PluxelJS/pluxel.git","https://github.com/PluxelJS/pluxel"]}',
			),
		).toThrow(/duplicate/i)
		expect(() =>
			parseSourceProjectConfig('{"version":1,"sources":["github.com/acme/repo"],"path":".."}'),
		).toThrow(/unknown field.*path/i)
	})

	it('atomically registers an absolute checkout by repository identity', async () => {
		const root = await createTemporaryRoot()
		const registryPath = resolve(root, 'config/source-checkouts.json')
		registerSourceCheckout({
			registryPath,
			repository: 'git@github.com:PluxelJS/pluxel.git',
			checkoutRoot: resolve(root, 'checkouts/pluxel'),
		})
		expect(readSourceCheckoutRegistry(registryPath)).toEqual({
			version: 1,
			checkouts: {
				'https://github.com/PluxelJS/pluxel': resolve(root, 'checkouts/pluxel'),
			},
		})
	})
})

describe('source workspace membership', () => {
	it('does not traverse artifact trees outside declared workspace branches', async () => {
		const root = await createTemporaryRoot()
		await writeJson(resolve(root, 'package.json'), { name: 'root' })
		await writeJson(resolve(root, 'host/package.json'), { name: 'host' })
		await writeJson(resolve(root, 'packages/active/package.json'), { name: 'active' })
		await writeJson(resolve(root, 'packages/excluded/package.json'), { name: 'excluded' })
		await writeJson(resolve(root, 'vendor/one/react/package.json'), { name: 'react' })
		await writeJson(resolve(root, 'artifacts/deep/package.json'), { name: 'artifact' })
		await writeJson(resolve(root, 'host/web/package.json'), { name: 'web' })
		await writeJson(resolve(root, 'packages/active/src/deep/package.json'), { name: 'deep' })
		await writeFile(
			resolve(root, 'pnpm-workspace.yaml'),
			"packages:\n  - host\n  - packages/*\n  - '!packages/excluded'\n  - vendor/{one,two}/react\n",
		)
		vi.mocked(readdir).mockClear()
		const scanned = await scanSourceWorkspace(root)
		expect(scanned.packages.map((pkg) => pkg.name).sort()).toEqual([
			'active',
			'host',
			'react',
			'root',
		])
		const visited = vi.mocked(readdir).mock.calls.map(([directory]) => directory)
		for (const path of ['artifacts', 'host/web', 'packages/active/src'])
			expect(visited).not.toContain(resolve(root, path))
	})

	it('keeps overlapping, recursive and compound member globs reachable', async () => {
		const root = await createTemporaryRoot()
		await writeJson(resolve(root, 'package.json'), { private: true })
		for (const dir of ['host', 'host/web', 'plugins/x/y/z', 'tools/nested/lib', 'tools/cli'])
			await writeJson(resolve(root, dir, 'package.json'), { name: dir })
		await writeFile(
			resolve(root, 'pnpm-workspace.yaml'),
			"packages: ['host', 'host/web', 'plugins/**', 'tools/{nested/lib,cli}']\n",
		)
		const workspace = await scanSourceWorkspace(root)
		expect([...workspace.packagesByName.keys()].sort()).toEqual([
			'host',
			'host/web',
			'plugins/x/y/z',
			'tools/cli',
			'tools/nested/lib',
		])
	})

	it('keeps catalog-only pnpm workspaces at the root package', async () => {
		const root = await createTemporaryRoot()
		await writeJson(resolve(root, 'package.json'), { name: 'root' })
		await writeJson(resolve(root, 'packages/hidden/package.json'), { name: 'hidden' })
		await writeFile(resolve(root, 'pnpm-workspace.yaml'), 'catalog:\n  example: 1.0.0\n')
		const scanned = await scanSourceWorkspace(root)
		expect(scanned.packages.map((pkg) => pkg.name)).toEqual(['root'])
		await writeJson(resolve(root, 'package.json'), { name: 'root', workspaces: ['packages/*'] })
		await expect(scanSourceWorkspace(root)).rejects.toThrow('pnpm-workspace.yaml')
	})
})

describe('source workspace planning', () => {
	it('pins independent consumer worktrees and switches only the requested repository', async () => {
		const root = await createTemporaryRoot()
		const repository = 'https://example.com/acme/provider'
		const original = resolve(root, 'first')
		const next = resolve(root, 'next')
		const consumer = resolve(root, 'consumer')
		for (const provider of [original, next]) {
			await createWorkspace(provider, { 'pkg/package.json': { name: '@acme/dep' } })
			execFileSync('git', ['init', '-q', provider])
			execFileSync('git', ['-C', provider, 'remote', 'add', 'origin', repository])
		}
		await createWorkspace(
			consumer,
			{ 'app/package.json': { name: 'app', dependencies: { '@acme/dep': '*' } } },
			[repository],
		)
		const registryPath = resolve(root, 'registry.json')
		await writeJson(registryPath, { version: 1, checkouts: { [repository]: next } })
		const plan = () => createSourceWorkspacePlan({ root: consumer, registryPath })
		const initial = await plan()
		expect(initial.checkouts[0]?.root).toBe(next)
		await writeJson(resolve(consumer, '.pluxel/development.json'), {
			version: 1,
			source: { kind: 'git', root: original, version: '1' },
			complete: true,
			checkouts: { [repository]: original },
		})
		await writeFile(registryPath, 'invalid unrelated registry')
		const bound = await plan()
		expect(bound.checkouts[0]).toMatchObject({ root: original, origin: 'bound' })
		const switched = await createSourceWorkspacePlan({
			root: consumer,
			registryPath,
			checkout: next,
		})
		expect(switched.checkouts[0]).toMatchObject({ root: next, origin: 'explicit' })
		await expect(
			createSourceWorkspacePlan({ root: consumer, registryPath, checkout: resolve(next, 'pkg') }),
		).rejects.toThrow('Git worktree root')
		execFileSync('git', [
			'-C',
			next,
			'remote',
			'set-url',
			'origin',
			'https://example.com/unrelated',
		])
		await expect(
			createSourceWorkspacePlan({ root: consumer, registryPath, checkout: next }),
		).rejects.toThrow('is not a source')
	})

	it('migrates its old hook and preserves a custom hook alongside the committed helper', async () => {
		const root = await createTemporaryRoot()
		ensureSourcePnpmfileBootstrap(root)
		ensureSourcePnpmfileBootstrap(root, true)
		expect(applicationSourceHook(root)).toBe('.pnpmfile.cjs')
		const custom = 'module.exports = { hooks: {} }\n'
		await writeFile(resolve(root, '.pnpmfile.cjs'), custom)
		expect(() => ensureSourcePnpmfileBootstrap(root, true)).toThrow('Commit both files')
		expect(await readFile(resolve(root, '.pnpmfile.cjs'), 'utf8')).toBe(custom)
		await writeFile(
			resolve(root, '.pnpmfile.cjs'),
			"module.exports = require('./pluxel.pnpmfile.cjs')\n",
		)
		ensureSourcePnpmfileBootstrap(root, true)
		expect(applicationSourceHook(root)).toBe('pluxel.pnpmfile.cjs')
	})
	it.each(['.pnpmfile.cjs', 'pluxel.pnpmfile.cjs'])(
		'refreshes a committed generated %s only while its original bytes match',
		async (file) => {
			const root = await createTemporaryRoot()
			const old = '// Generated by pluxel source install. Older version.\n'
			const rootPath = resolve(root, '.pnpmfile.cjs')
			if (file !== '.pnpmfile.cjs')
				await writeFile(rootPath, "module.exports = require('./pluxel.pnpmfile.cjs')\n")
			await writeFile(resolve(root, file), old)
			await writeJson(resolve(root, '.ci/pluxel/manifest.json'), {
				inputs: { [file]: createHash('sha256').update(old).digest('hex') },
			})
			expect(applicationSourceHook(root, true)).toBe(file)
			execFileSync('git', ['init', '-q', root])
			execFileSync('git', ['-C', root, 'add', '-A'])
			execFileSync('git', [
				'-C',
				root,
				'-c',
				'user.name=source test',
				'-c',
				'user.email=test@example.org',
				'-c',
				'core.hooksPath=/dev/null',
				'commit',
				'-qm',
				'original',
			])
			await writeFile(resolve(root, file), old + '// user edit\n')
			expect(() => ensureSourcePnpmfileBootstrap(root, true)).toThrow(/custom.*(hook|pnpm)/i)
			expect(await readFile(resolve(root, file), 'utf8')).toBe(old + '// user edit\n')
			await writeFile(resolve(root, file), old)
			ensureSourcePnpmfileBootstrap(root, true)
			expect(applicationSourceHook(root)).toBe(file)
		},
	)
	it('installs a nested checkout with the same implicit CLI source as a direct consumer', async () => {
		const root = await createTemporaryRoot()
		const upstream = resolve(root, 'pluxel')
		cliCheckout.path = upstream
		const middle = resolve(root, 'chatbot')
		const consumer = resolve(root, 'app')
		await createWorkspace(upstream, {
			'core/package.json': { name: '@pluxel/core', version: '1.0.0' },
			'host-vite/package.json': { name: '@pluxel/host-vite', version: '1.0.0' },
		})
		await createWorkspace(
			middle,
			{
				'bot/package.json': {
					name: '@acme/bot',
					version: '1.0.0',
					dependencies: { '@pluxel/core': '*' },
					devDependencies: { '@pluxel/host-vite': '*' },
				},
			},
			[],
		)
		await createWorkspace(
			consumer,
			{
				'app/package.json': { name: '@acme/app', dependencies: { '@acme/bot': '*' } },
			},
			['https://github.com/acme/chatbot'],
		)
		const registryPath = resolve(root, 'registry.json')
		await writeJson(registryPath, {
			version: 1,
			checkouts: {
				'https://github.com/PluxelJS/pluxel': upstream,
				'https://github.com/acme/chatbot': middle,
			},
		})
		const plan = await createSourceWorkspacePlan({ root: consumer, registryPath })
		const direct = await createSourceWorkspacePlan({ root: middle, registryPath })
		const nested = plan.checkouts.find((checkout) => checkout.root === middle)!
		expect(sourceCheckoutInstallOverrides(nested, plan)).toEqual(direct.overrides)
		expect(direct.overrides).toHaveProperty('@pluxel/host-vite')
		expect(plan.overrides).not.toHaveProperty('@pluxel/host-vite')
		expect(plan.executionLevels.map((level) => level.map((checkout) => checkout.root))).toEqual([
			[upstream],
			[middle],
		])
		await writeJson(resolve(middle, 'bot/package.json'), { name: '@acme/bot', version: '1.0.0' })
		const standalone = await createSourceWorkspacePlan({ root: consumer, registryPath })
		expect(
			sourceCheckoutInstallOverrides(
				standalone.checkouts.find((checkout) => checkout.root === middle)!,
				standalone,
			),
		).toEqual({})
	})

	it('does not replace independent npm pncat with the CLI build dependency', async () => {
		const root = await createTemporaryRoot()
		const upstream = resolve(root, 'upstream')
		cliCheckout.path = upstream
		const consumer = resolve(root, 'consumer')
		// Use the actual package identities so accidentally naming the private fork
		// "pncat" reproduces the source overlay collision.
		const cli = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
		const pncat = JSON.parse(
			await readFile(new URL('../../../vendor/pncat/package.json', import.meta.url), 'utf8'),
		)
		await createWorkspace(upstream, { 'cli/package.json': cli, 'tool/package.json': pncat })
		await createWorkspace(consumer, {
			'app/package.json': {
				name: 'app',
				devDependencies: { '@pluxel/cli': '^1.0.0', pncat: '^0.13.4' },
			},
		})
		const registryPath = resolve(root, 'registry.json')
		await writeJson(registryPath, {
			version: 1,
			checkouts: { 'https://github.com/PluxelJS/pluxel': upstream },
		})
		const plan = await createSourceWorkspacePlan({ root: consumer, registryPath })
		expect(plan.selectedPackages.map((pkg) => pkg.name)).toEqual(['@pluxel/cli'])
		expect(plan.overrides).not.toHaveProperty('pncat')
	})

	it('discovers transitive checkouts and derives only the consumed package closure', async () => {
		const root = await createTemporaryRoot()
		const upstream = resolve(root, 'upstream')
		const middle = resolve(root, 'middle')
		const consumer = resolve(root, 'consumer')
		await createWorkspace(upstream, {
			'a/package.json': {
				name: '@acme/a',
				version: '1.0.0',
				scripts: { build: 'build-a' },
				devDependencies: { '@acme/unused': '^1.0.0' },
				peerDependencies: { '@acme/unused': '^1.0.0' },
				peerDependenciesMeta: { '@acme/unused': { optional: true } },
			},
			'unused/package.json': { name: '@acme/unused', version: '1.0.0' },
		})
		await createWorkspace(
			middle,
			{
				'b/package.json': {
					name: '@acme/b',
					version: '1.0.0',
					peerDependencies: { '@acme/a': '^1.0.0' },
				},
			},
			['https://github.com/acme/upstream'],
		)
		await createWorkspace(
			consumer,
			{
				'app/package.json': {
					name: '@acme/app',
					version: '1.0.0',
					dependencies: { '@acme/b': '^1.0.0' },
				},
			},
			['https://github.com/acme/middle'],
		)
		const registryPath = resolve(root, 'source-checkouts.json')
		await writeJson(registryPath, {
			version: 1,
			checkouts: {
				'https://github.com/acme/upstream': upstream,
				'https://github.com/acme/middle': middle,
			},
		})

		const plan = await createSourceWorkspacePlan({ root: consumer, registryPath })
		expect(plan.checkouts.map((checkout) => checkout.repository)).toEqual([
			'https://github.com/acme/upstream',
			'https://github.com/acme/middle',
		])
		expect(
			plan.executionLevels.map((level) => level.map((checkout) => checkout.repository)),
		).toEqual([['https://github.com/acme/upstream'], ['https://github.com/acme/middle']])
		expect(plan.selectedPackages.map((pkg) => pkg.name)).toEqual(['@acme/a', '@acme/b'])
		expect(plan.overrides).toEqual({
			'@acme/a': `link:${resolve(upstream, 'a')}`,
			'@acme/b': `link:${resolve(middle, 'b')}`,
		})
		expect(sourceCheckoutInstallOverrides(plan.checkouts[1]!, plan)).toEqual({
			'@acme/a': `link:${resolve(upstream, 'a')}`,
		})
		expect(plan.overrides).not.toHaveProperty('@acme/unused')

		for (const checkout of plan.checkouts) {
			execFileSync('git', ['init', '-q', checkout.root])
			execFileSync('git', ['-C', checkout.root, 'remote', 'add', 'origin', checkout.repository])
		}
		const beforeInstall = await diagnoseSourceWorkspacePlan(plan)
		expect(beforeInstall.errors).toEqual(
			expect.arrayContaining([expect.stringContaining('Source overlay is not installed')]),
		)
		for (const checkout of plan.checkouts) {
			const overrides = sourceCheckoutInstallOverrides(checkout, plan)
			if (Object.keys(overrides).length === 0) continue
			const stable = materializeSourceOverrides(checkout.root, overrides, plan.checkouts)
			ensureSourcePnpmfileBootstrap(checkout.root)
			writeSourcePnpmfile(checkout.root, stable)
		}
		const stable = materializeSourceOverrides(consumer, plan.overrides, plan.checkouts)
		ensureSourcePnpmfileBootstrap(consumer, true)
		writeSourcePnpmfile(consumer, stable)
		const uninstalled = await diagnoseSourceWorkspacePlan(plan)
		expect(uninstalled.errors).toEqual(
			expect.arrayContaining([expect.stringContaining('(not installed)')]),
		)
		for (const [member, name, target] of [
			[resolve(consumer, 'app'), 'b', resolve(middle, 'b')],
			[resolve(middle, 'b'), 'a', resolve(upstream, 'a')],
		] as const) {
			await mkdir(resolve(member, 'node_modules/@acme'), { recursive: true })
			await symlink(target, resolve(member, 'node_modules/@acme', name), 'dir')
		}
		const afterInstall = await diagnoseSourceWorkspacePlan(plan)
		expect(afterInstall.errors).toEqual([])
	})

	it('orders repositories from selected package dependencies and prunes unused sources', async () => {
		const root = await createTemporaryRoot()
		const provider = resolve(root, 'provider')
		const dependent = resolve(root, 'dependent')
		const unused = resolve(root, 'unused')
		const consumer = resolve(root, 'consumer')
		await createWorkspace(provider, {
			'b/package.json': { name: '@acme/b', version: '1.0.0' },
		})
		await createWorkspace(dependent, {
			'a/package.json': {
				name: '@acme/a',
				version: '1.0.0',
				dependencies: { '@acme/b': '^1.0.0' },
			},
		})
		await createWorkspace(unused, {
			'unused/package.json': { name: '@acme/unused', version: '1.0.0' },
		})
		await createWorkspace(
			consumer,
			{
				'app/package.json': {
					name: '@acme/app',
					version: '1.0.0',
					dependencies: { '@acme/a': '^1.0.0' },
				},
			},
			[
				'https://github.com/acme/dependent',
				'https://github.com/acme/provider',
				'https://github.com/acme/unused',
			],
		)
		const registryPath = resolve(root, 'source-checkouts.json')
		await writeJson(registryPath, {
			version: 1,
			checkouts: {
				'https://github.com/acme/dependent': dependent,
				'https://github.com/acme/provider': provider,
				'https://github.com/acme/unused': unused,
			},
		})

		const plan = await createSourceWorkspacePlan({ root: consumer, registryPath })
		expect(plan.checkouts.map((checkout) => checkout.repository)).not.toContain(
			'https://github.com/acme/unused',
		)
		expect(
			plan.executionLevels.map((level) => level.map((checkout) => checkout.repository)),
		).toEqual([['https://github.com/acme/provider'], ['https://github.com/acme/dependent']])
	})

	it('fails before pnpm resolves private source packages when the overlay is absent', async () => {
		const root = await createTemporaryRoot()
		ensureSourcePnpmfileBootstrap(root)
		const require = createRequire(resolve(root, 'package.json'))
		expect(() => require('./.pnpmfile.cjs')).toThrow(
			'Source overlay is missing. Run `pluxel source install`',
		)
	})

	it('resets pnpm workspace ownership for each independent checkout', () => {
		vi.stubEnv('PNPM_CONFIG_WORKSPACE_DIR', '/consumer')
		vi.stubEnv('COREPACK_ROOT', '/consumer/corepack')
		try {
			expect(sourceChildEnvironment('/provider').PNPM_CONFIG_WORKSPACE_DIR).toBe('/provider')
			expect(sourceChildEnvironment('/core').PNPM_CONFIG_WORKSPACE_DIR).toBe('/core')
			expect(sourceChildEnvironment('/core').COREPACK_ROOT).toBeUndefined()
			expect(process.env.PNPM_CONFIG_WORKSPACE_DIR).toBe('/consumer')
		} finally {
			vi.unstubAllEnvs()
		}
	})

	it('runs the provider local Vite+ launcher without invoking its package manager', async () => {
		const root = await createTemporaryRoot()
		const provider = resolve(root, 'provider')
		const consumer = resolve(root, 'consumer')
		await createWorkspace(provider, {
			'package.json': { name: 'provider', devDependencies: { 'vite-plus': '*' } },
			'lib/package.json': {
				name: '@acme/lib',
				exports: './dist/index.js',
				scripts: { build: 'vp run build' },
			},
		})
		await createWorkspace(
			consumer,
			{
				'app/package.json': { name: 'app', dependencies: { '@acme/lib': '*' } },
			},
			['https://github.com/acme/provider'],
		)
		const registryPath = resolve(root, 'registry.json')
		await writeJson(registryPath, {
			version: 1,
			checkouts: { 'https://github.com/acme/provider': provider },
		})
		const plan = await createSourceWorkspacePlan({ root: consumer, registryPath })
		await expect(buildSourceWorkspace({ plan, log: () => {} })).rejects.toThrow(/vite-plus/)
		await writeJson(resolve(provider, 'node_modules/vite-plus/package.json'), {
			name: 'vite-plus',
			type: 'module',
			bin: { vp: './launcher.mjs' },
		})
		await writeFile(
			resolve(provider, 'node_modules/vite-plus/launcher.mjs'),
			"import { writeFileSync } from 'node:fs'; writeFileSync('observed.json', JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), workspace: process.env.PNPM_CONFIG_WORKSPACE_DIR, targets: process.env.PLUXEL_SOURCE_BUILD_TARGETS }));",
		)
		await buildSourceWorkspace({ plan, force: true, log: () => {} })
		expect(JSON.parse(await readFile(resolve(provider, 'observed.json'), 'utf8'))).toEqual({
			args: ['run', '--no-cache', '@acme/lib#build'],
			cwd: provider,
			workspace: provider,
		})
		await writeJson(resolve(provider, 'package.json'), {
			name: 'provider',
			devDependencies: { 'vite-plus': '*' },
			pluxel: { sourceBuildTask: 'source:compile' },
		})
		const aggregate = await createSourceWorkspacePlan({ root: consumer, registryPath })
		await buildSourceWorkspace({ plan: aggregate, log: () => {} })
		expect(JSON.parse(await readFile(resolve(provider, 'observed.json'), 'utf8'))).toEqual({
			args: ['run', '--workspace-root', 'source:compile'],
			cwd: provider,
			workspace: provider,
			targets: '["@acme/lib"]',
		})
	})

	it('derives install and build commands from source artifact contracts', () => {
		expect(createSourceInstallArgs({ '@acme/app': 'link:/src/app' })).toEqual(['install'])
		expect(createSourceInstallArgs({})).toEqual(['install'])
		expect(createSourceInstallArgs({}, true)).toEqual(['install', '--frozen-lockfile'])
		expect(createPnpmInvocation('pnpm@11.12.0', ['install'])).toEqual({
			command: 'corepack',
			args: ['pnpm', 'install'],
		})
		expect(() => createPnpmInvocation('npm@11.0.0', ['install'])).toThrow(/require pnpm/i)

		expect(
			sourcePackageNeedsBuild({
				scripts: { build: 'vite build' },
				exports: { '.': './src/index.ts' },
			}),
		).toBe(false)
		expect(
			sourcePackageNeedsBuild({
				scripts: { build: 'tsdown' },
				exports: { '.': { '@pluxel/source': './src/index.ts', default: './dist/index.mjs' } },
			}),
		).toBe(true)
		expect(sourcePackageNeedsBuild({ scripts: { build: 'tsdown' }, bin: './bin/cli.mjs' })).toBe(
			true,
		)
		expect(
			sourcePackageNeedsBuild({
				scripts: { build: 'custom-build' },
				exports: './generated-custom/index.mjs',
				pluxel: { sourceBuild: true },
			}),
		).toBe(true)
		expect(
			sourcePackageNeedsBuild({
				scripts: { build: 'tsdown' },
				exports: './dist/index.mjs',
				pluxel: { sourceBuild: false },
			}),
		).toBe(false)
		const names = ['@acme/app', '@acme/shared']
		expect(createSourceBuildArgs(names, true, true, 'source:compile')).toEqual([
			['run', '--no-cache', '--workspace-root', 'source:compile'],
		])
		expect(createSourceBuildArgs(names, true)).toEqual([
			['run', '@acme/app#build'],
			['run', '@acme/shared#build'],
		])
		expect(createSourceBuildArgs(['@acme/app'], false)).toEqual([
			['--filter', '@acme/app...', '--if-present', 'run', 'build'],
		])
		expect(() => createSourceBuildArgs(names, false, false, 'source:compile')).toThrow('Vite+')

		const artifact = {
			name: '@acme/artifact',
			dir: '/source/artifact',
			manifestPath: '/source/artifact/package.json',
			manifest: {
				scripts: { build: 'tsdown' },
				exports: { '.': { default: './dist/index.mjs' } },
			},
		}
		const sourceOnly = {
			name: '@acme/source-only',
			dir: '/source/source-only',
			manifestPath: '/source/source-only/package.json',
			manifest: {
				scripts: { build: 'vite build' },
				exports: { '.': './src/index.ts' },
			},
		}
		const sourcePlan = { selectedPackages: [artifact, sourceOnly] }
		expect(selectSourceBuildTargets(sourcePlan, ['@acme/artifact', '@acme/artifact'])).toEqual([
			artifact,
		])
		expect(() => selectSourceBuildTargets(sourcePlan, ['@acme/missing'])).toThrow(/not selected/i)
		expect(() => selectSourceBuildTargets(sourcePlan, ['@acme/source-only'])).toThrow(
			/does not expose a required build artifact/i,
		)
	})

	it('includes a source workspace root and resolves singletons from selected owners only', async () => {
		const root = await createTemporaryRoot()
		const source = resolve(root, 'source')
		const consumer = resolve(root, 'consumer')
		await createWorkspace(source, {
			'unused/package.json': {
				name: '@acme/unused',
				version: '1.0.0',
				dependencies: { 'drizzle-orm': '^0.45.0' },
			},
		})
		await writeJson(resolve(source, 'package.json'), {
			name: '@acme/root-package',
			version: '1.0.0',
			dependencies: { 'drizzle-orm': '^0.45.0' },
		})
		await createWorkspace(consumer, {
			'app/package.json': {
				name: '@acme/app',
				version: '1.0.0',
				dependencies: { '@acme/root-package': '^1.0.0' },
			},
		})
		await writeJson(resolve(consumer, 'pluxel.sources.jsonc'), {
			version: 1,
			sources: ['https://github.com/acme/source'],
			singletons: ['drizzle-orm'],
		})
		const registryPath = resolve(root, 'source-checkouts.json')
		await writeJson(registryPath, {
			version: 1,
			checkouts: { 'https://github.com/acme/source': source },
		})

		const plan = await createSourceWorkspacePlan({ root: consumer, registryPath })
		expect(plan.selectedPackages.map((pkg) => pkg.name)).toEqual(['@acme/root-package'])
		expect(plan.overrides).toEqual({
			'@acme/root-package': `link:${source}`,
			'drizzle-orm': `link:${resolve(source, 'node_modules/drizzle-orm')}`,
		})
	})

	it.each(['shared', 'conflicting', 'missing'] as const)(
		'checks physical peer singleton installations: %s',
		async (installation) => {
			const root = await createTemporaryRoot()
			const source = resolve(root, 'source')
			const consumer = resolve(root, 'consumer')
			await createWorkspace(source, {
				'a/package.json': { name: '@acme/a', peerDependencies: { react: '^19.0.0' } },
				'b/package.json': { name: '@acme/b', peerDependencies: { react: '^19.0.0' } },
				'unused/package.json': { name: '@acme/unused', peerDependencies: { react: '^18.0.0' } },
			})
			await createWorkspace(consumer, {
				'app/package.json': {
					name: '@acme/app',
					dependencies: { '@acme/a': '*', '@acme/b': '*' },
				},
			})
			await writeJson(resolve(consumer, 'pluxel.sources.jsonc'), {
				version: 1,
				sources: ['https://github.com/acme/source'],
				singletons: ['react'],
			})
			const registryPath = resolve(root, 'source-checkouts.json')
			await writeJson(registryPath, {
				version: 1,
				checkouts: { 'https://github.com/acme/source': source },
			})
			const shared = resolve(source, 'node_modules/react')
			await mkdir(shared, { recursive: true })
			await mkdir(resolve(source, 'a/node_modules'), { recursive: true })
			await mkdir(resolve(source, 'b/node_modules'), { recursive: true })
			await symlink(shared, resolve(source, 'a/node_modules/react'), 'dir')
			if (installation === 'shared')
				await symlink(shared, resolve(source, 'b/node_modules/react'), 'dir')
			else if (installation === 'conflicting') await mkdir(resolve(source, 'b/node_modules/react'))
			const plan = createSourceWorkspacePlan({ root: consumer, registryPath })
			const outcome = await plan
				.then((value) => {
					verifySourceSingletons(value)
					return value.overrides.react.replace(source, '<source>')
				})
				.catch((error: Error) => error.message)
			const expected = {
				shared: 'link:<source>/a/node_modules/react',
				missing: expect.stringContaining('Cannot resolve singleton react for @acme/b'),
				conflicting: expect.stringContaining(
					'Singleton react resolves to different source installations',
				),
			}
			expect(outcome).toEqual(expected[installation])
		},
	)

	it('uses the most specific checkout and a stable proxy when repositories are nested', async () => {
		const root = await createTemporaryRoot()
		const parent = resolve(root, 'parent')
		const consumer = resolve(parent, 'local-projects/consumer')
		const child = resolve(parent, 'local-projects/child')
		const childPackage = resolve(child, 'packages/example')
		const childRepository = 'https://github.com/acme/child'
		await Promise.all([
			mkdir(consumer, { recursive: true }),
			mkdir(childPackage, { recursive: true }),
		])
		const checkouts: ResolvedSourceCheckout[] = [
			{
				repository: 'https://github.com/acme/parent',
				root: parent,
				origin: 'registered',
				workspace: {} as never,
				sources: [],
				singletons: [],
			},
			{
				repository: childRepository,
				root: child,
				origin: 'registered',
				workspace: {} as never,
				sources: [],
				singletons: [],
			},
		]
		const repositoryPath = resolve(
			consumer,
			'.pluxel/sources',
			createHash('sha256').update(childRepository).digest('hex').slice(0, 12),
		)
		await mkdir(resolve(consumer, '.pluxel/sources'), { recursive: true })
		await symlink(child, repositoryPath)
		expect(() =>
			materializeSourceOverrides(consumer, { '@acme/example': `link:${childPackage}` }, checkouts),
		).toThrow('Refusing to replace non-directory source path')
		expect(await readlink(repositoryPath)).toBe(child)
		await rm(repositoryPath)

		const stable = materializeSourceOverrides(
			consumer,
			{ '@acme/example': `link:${childPackage}` },
			checkouts,
		)
		expect(stable['@acme/example']).toMatch(
			/^link:\.pluxel\/sources\/[a-f\d]{12}\/acme\+example-[a-f\d]{12}$/,
		)
		const repositories = await readdir(resolve(consumer, '.pluxel/sources'))
		expect(repositories).toHaveLength(1)
		const repositoryProxy = resolve(consumer, '.pluxel/sources', repositories[0]!)
		const repositoryStat = await lstat(repositoryProxy)
		expect(repositoryStat.isDirectory()).toBe(true)
		const packages = await readdir(repositoryProxy)
		expect(packages).toHaveLength(1)
		expect(resolve(repositoryProxy, await readlink(resolve(repositoryProxy, packages[0]!)))).toBe(
			childPackage,
		)

		const movedPackage = resolve(child, 'modules/example')
		await mkdir(movedPackage, { recursive: true })
		const movedStable = materializeSourceOverrides(
			consumer,
			{ '@acme/example': `link:${movedPackage}` },
			checkouts,
		)
		expect(movedStable).toEqual(stable)
		expect(resolve(repositoryProxy, await readlink(resolve(repositoryProxy, packages[0]!)))).toBe(
			movedPackage,
		)
	})

	it('rejects a source package that contains the consumer workspace', async () => {
		const root = await createTemporaryRoot()
		const sourcePackage = resolve(root, 'source')
		const consumer = resolve(sourcePackage, 'local-projects/consumer')
		await mkdir(consumer, { recursive: true })

		expect(() =>
			materializeSourceOverrides(consumer, { '@acme/source': `link:${sourcePackage}` }, [
				{
					repository: 'https://github.com/acme/source',
					root: sourcePackage,
					origin: 'registered',
					workspace: {} as never,
					sources: [],
					singletons: [],
				},
			]),
		).toThrow(/contains the consumer workspace/i)
	})

	it('warns when consumer and source checkout resolve different physical copies of identity-sensitive peers', async () => {
		const root = await createTemporaryRoot()
		const provider = resolve(root, 'provider')
		const consumer = resolve(root, 'consumer')
		const repository = 'https://github.com/acme/provider'
		await createWorkspace(provider, {
			'http/package.json': {
				name: '@acme/http',
				version: '1.0.0',
				peerDependencies: { elysia: '^1.0.0' },
				devDependencies: { 'drizzle-orm': '^0.45.0' },
			},
		})
		execFileSync('git', ['init', '-q', provider])
		execFileSync('git', ['-C', provider, 'remote', 'add', 'origin', repository])
		await createWorkspace(
			consumer,
			{
				'app/package.json': {
					name: '@acme/app',
					version: '1.0.0',
					dependencies: { '@acme/http': '^1.0.0', elysia: '^1.0.0', 'drizzle-orm': '^0.45.0' },
				},
			},
			[repository],
		)
		const registryPath = resolve(root, 'source-checkouts.json')
		await writeJson(registryPath, {
			version: 1,
			checkouts: { [repository]: provider },
		})

		const plan = await createSourceWorkspacePlan({ root: consumer, registryPath })
		const stable = materializeSourceOverrides(consumer, plan.overrides, plan.checkouts)
		ensureSourcePnpmfileBootstrap(consumer, true)
		writeSourcePnpmfile(consumer, stable)
		await mkdir(resolve(consumer, 'app/node_modules/@acme'), { recursive: true })
		await symlink(
			resolve(provider, 'http'),
			resolve(consumer, 'app/node_modules/@acme/http'),
			'dir',
		)

		await writeJson(resolve(provider, 'node_modules/elysia/package.json'), {
			name: 'elysia',
			version: '1.0.0',
		})
		await writeJson(resolve(consumer, 'node_modules/elysia/package.json'), {
			name: 'elysia',
			version: '1.0.0',
		})
		await writeJson(resolve(provider, 'node_modules/drizzle-orm/package.json'), {
			name: 'drizzle-orm',
			version: '0.45.0',
		})
		await writeJson(resolve(consumer, 'node_modules/drizzle-orm/package.json'), {
			name: 'drizzle-orm',
			version: '0.45.0',
		})

		vi.mocked(readdir).mockClear()
		const duplicate = await diagnoseSourceWorkspacePlan(plan)
		expect(vi.mocked(readdir).mock.calls.filter(([dir]) => dir === consumer)).toHaveLength(1)
		expect(duplicate.errors).toEqual([])
		expect(duplicate.warnings).toEqual([
			`Duplicate physical installation of elysia between consumer (${await realpath(resolve(consumer, 'node_modules/elysia'))}) and source checkout (${await realpath(resolve(provider, 'node_modules/elysia'))}); add "elysia" to pluxel.sources.jsonc#singletons and re-run pluxel source install to avoid nominal type or runtime mismatches.`,
		])

		await rm(resolve(consumer, 'node_modules/elysia'), { recursive: true, force: true })
		await symlink(
			resolve(provider, 'node_modules/elysia'),
			resolve(consumer, 'node_modules/elysia'),
			'dir',
		)
		const shared = await diagnoseSourceWorkspacePlan(plan)
		expect(shared.errors).toEqual([])
		expect(shared.warnings).toEqual([])

		await rm(resolve(consumer, 'node_modules/elysia'), { recursive: true, force: true })
		await writeJson(resolve(consumer, 'node_modules/elysia/package.json'), {
			name: 'elysia',
			version: '1.0.0',
		})
		await writeJson(resolve(consumer, 'pluxel.sources.jsonc'), {
			version: 1,
			sources: [repository],
			singletons: ['elysia'],
		})
		const withSingleton = await createSourceWorkspacePlan({ root: consumer, registryPath })
		const singletonDiagnostics = await diagnoseSourceWorkspacePlan(withSingleton)
		expect(singletonDiagnostics.warnings).toEqual([])
	})

	it('removes stale .ci/pluxel/node_modules while preserving committed archive files', async () => {
		const root = await createTemporaryRoot()
		expect(removeStaleArchiveNodeModules(root)).toBe(false)

		await writeJson(resolve(root, '.ci/pluxel/manifest.json'), { version: 1, packages: [] })
		await writeFile(resolve(root, '.ci/pluxel/pnpm-lock.yaml'), "lockfileVersion: '9.0'\n")
		await writeFile(resolve(root, '.ci/pluxel/pkg-deadbeef.tgz'), 'tarball-bytes')
		await writeJson(resolve(root, '.ci/pluxel/node_modules/@pluxel/core/package.json'), {
			name: '@pluxel/core',
			version: '1.0.0',
		})

		expect(removeStaleArchiveNodeModules(root)).toBe(true)
		expect(existsSync(resolve(root, '.ci/pluxel/node_modules'))).toBe(false)
		expect(JSON.parse(await readFile(resolve(root, '.ci/pluxel/manifest.json'), 'utf8'))).toEqual({
			version: 1,
			packages: [],
		})
		expect(await readFile(resolve(root, '.ci/pluxel/pnpm-lock.yaml'), 'utf8')).toBe(
			"lockfileVersion: '9.0'\n",
		)
		expect(await readFile(resolve(root, '.ci/pluxel/pkg-deadbeef.tgz'), 'utf8')).toBe(
			'tarball-bytes',
		)
		expect(removeStaleArchiveNodeModules(root)).toBe(false)
	})
})

async function createTemporaryRoot() {
	const root = await mkdtemp(resolve(tmpdir(), 'pluxel-source-test-'))
	temporaryRoots.push(root)
	return root
}

async function createWorkspace(
	root: string,
	packages: Record<string, Record<string, unknown>>,
	sources?: string[],
) {
	await writeJson(resolve(root, 'package.json'), {
		name: `fixture-${root.split('/').at(-1)}`,
		private: true,
	})
	await writeFile(resolve(root, 'pnpm-workspace.yaml'), "packages:\n  - '*'\n", 'utf8')
	for (const [path, manifest] of Object.entries(packages)) {
		await writeJson(resolve(root, path), manifest)
	}
	if (sources) {
		await writeJson(resolve(root, 'pluxel.sources.jsonc'), { version: 1, sources })
	}
}

async function writeJson(path: string, value: unknown) {
	await mkdir(resolve(path, '..'), { recursive: true })
	await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}
