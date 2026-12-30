import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
	checkPluxelWorkspace,
	PLUXEL_TASK_UNTRACKED_ENV,
	pluxelHostTasks,
	pluxelMemberTasks,
	pluxelOxlintConfig,
	pluxelStandalonePluginTasks,
	pluxelTaskCache,
	pluxelWorkspaceCompileTasks,
	pluxelWorkspaceTasks,
	pluxelWorkspaceTestTasks,
} from '@pluxel/rolldown/config'
import { crawlAbsoluteFiles, loadWorkspaceInfo } from '@pluxel/rolldown/internal/workspace'
import { parseSync } from 'oxc-parser'
import { scanPackageViteConfig } from '../src/config/vite-config-scan.ts'
import { nodeWorkspaceFs } from '../src/workspace/fs.ts'

const roots: string[] = []
async function fixture() {
	const root = await mkdtemp(join(tmpdir(), 'pluxel-workspace-info-'))
	roots.push(root)
	await writeFile(join(root, 'package.json'), '{"name":"root"}')
	return root
}
afterEach(async () => {
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe('workspace member discovery', () => {
	it('keeps an explicit single package even when packages and apps directories exist', async () => {
		const root = await fixture()
		await mkdir(join(root, 'packages/hidden'), { recursive: true })
		await writeFile(join(root, 'packages/hidden/package.json'), '{"name":"hidden"}')
		const info = await loadWorkspaceInfo(root)
		expect(info.isMonorepo).toBe(false)
		expect(info.patterns).toEqual([])
		expect(info.packageDirs).toEqual([])
	})

	it('reads only pnpm membership and rejects malformed selected manifests', async () => {
		const root = await fixture()
		await mkdir(join(root, 'plugins/good'), { recursive: true })
		await mkdir(join(root, 'plugins/bad'), { recursive: true })
		await writeFile(join(root, 'plugins/good/package.json'), '{"name":"good"}')
		await writeFile(join(root, 'plugins/bad/package.json'), '{broken')
		await writeFile(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - plugins/*\n')
		await expect(loadWorkspaceInfo(root)).rejects.toThrow(join(root, 'plugins/bad/package.json'))
		await writeFile(join(root, 'plugins/bad/package.json'), '{"name":"bad"}')
		const discovered = await loadWorkspaceInfo(root)
		expect(discovered.packageDirs).toEqual([join(root, 'plugins/bad'), join(root, 'plugins/good')])
	})

	it('rejects unsupported declarations, missing literal members and unknown roots', async () => {
		const root = await fixture()
		await writeFile(join(root, 'pnpm-workspace.yaml'), 'packages: [')
		await expect(loadWorkspaceInfo(root)).rejects.toThrow('pnpm-workspace.yaml')
		await writeFile(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - ../outside\n')
		await expect(loadWorkspaceInfo(root)).rejects.toThrow('Unsupported workspace pattern')
		await writeFile(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - missing\n')
		await expect(loadWorkspaceInfo(root)).rejects.toThrow(
			'Declared workspace member does not exist',
		)
		await expect(loadWorkspaceInfo(join(root, 'unknown'))).rejects.toThrow(
			'Workspace root must contain package.json',
		)
		await writeFile(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - plugins/*\n')
		const empty = await loadWorkspaceInfo(root)
		expect(empty.packageDirs).toEqual([])
	})

	it('rejects a failed candidate scan rather than storing an empty result', async () => {
		const root = await fixture()
		await expect(crawlAbsoluteFiles({ roots: [join(root, 'missing')] })).rejects.toThrow(
			'Cannot inspect scan root',
		)
		const fs = {
			...nodeWorkspaceFs,
			promises: {
				...nodeWorkspaceFs.promises,
				readdir: (async () => {
					throw Object.assign(new Error('denied'), { code: 'EACCES' })
				}) as typeof nodeWorkspaceFs.promises.readdir,
			},
		}
		await expect(crawlAbsoluteFiles({ roots: [root] }, fs)).rejects.toThrow(
			'Cannot enumerate directory',
		)
	})

	it('preserves directory enumeration failure instead of returning partial members', async () => {
		const root = await fixture()
		await mkdir(join(root, 'plugins'), { recursive: true })
		await writeFile(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - plugins/*\n')
		const fs = {
			...nodeWorkspaceFs,
			promises: {
				...nodeWorkspaceFs.promises,
				readdir: (async () => {
					throw Object.assign(new Error('denied'), { code: 'EACCES' })
				}) as typeof nodeWorkspaceFs.promises.readdir,
			},
		}
		await expect(loadWorkspaceInfo(root, fs)).rejects.toThrow(
			'Cannot enumerate workspace directory',
		)
	})
})

describe('@pluxel/rolldown/config task, cache, oxlint, and governance helpers', () => {
	it('builds deterministic cache exclusions including parent directories and { auto: false }', () => {
		const cache = pluxelTaskCache({
			output: ['web/dist/**'],
			input: ['custom/**'],
		})
		expect(cache.input).toEqual(
			expect.arrayContaining([
				{ auto: true },
				'!web/dist/**',
				'!web',
				'!web/dist',
				'custom/**',
				{ pattern: '!**/.pluxel/plugin-artifacts/**', base: 'workspace' },
				{ pattern: '!**/.pluxel/plugin-artifacts', base: 'workspace' },
				{ pattern: '!**/node_modules/.vite/**', base: 'workspace' },
				{ pattern: '!**/node_modules/.vite', base: 'workspace' },
			]),
		)
		expect(cache.untrackedEnv).toEqual(expect.arrayContaining([...PLUXEL_TASK_UNTRACKED_ENV]))

		const explicitOnly = pluxelTaskCache({
			output: ['dist/**'],
			input: [{ auto: false }, 'src/**'],
		})
		expect(explicitOnly.input).not.toContainEqual({ auto: true })
		expect(explicitOnly.input).not.toContain('!dist/**')
		expect(explicitOnly.input).toContain('src/**')
	})

	it('builds member, host, standalone, workspace tasks and oxlint baseline cleanly', async () => {
		const memberTasks = pluxelMemberTasks({ testPrerequisites: ['api:check'] })
		expect(memberTasks.compile?.command).toBe('vp pack')
		expect(memberTasks.compile?.cache).toMatchObject({ output: ['dist/**'] })
		expect(memberTasks['check-tests']?.dependsOn).not.toContain('compile')
		expect(memberTasks['check-tests']?.dependsOn).toContain('api:check')
		expect((memberTasks['check-tests']?.cache as { input?: unknown[] })?.input).toEqual(
			expect.arrayContaining(['!dist/**', '!dist']),
		)
		expect((memberTasks['check-types']?.cache as { input?: unknown[] })?.input).toEqual(
			expect.arrayContaining(['!dist/**', '!dist']),
		)

		const hostTasks = pluxelHostTasks({ web: true, i18n: true })
		expect(hostTasks['prepare-i18n']?.command).toBe('pluxel i18n')
		expect(hostTasks['compile-web']?.command).toBe('vp build --config vite.config.ts')
		expect(hostTasks.compile?.command).toBe('vp pack')
		expect(hostTasks.compile?.dependsOn).toContain('prepare-i18n')
		expect(hostTasks.compile?.dependsOn).toContain('compile-web')
		expect(hostTasks['compile-server']).toBeUndefined()

		const standalone = pluxelStandalonePluginTasks()
		expect(standalone.compile?.command).toBe('vp pack')
		expect(standalone['check-tests']?.dependsOn).toBeUndefined()
		expect((standalone['check-tests']?.cache as { input?: unknown[] })?.input).toEqual(
			expect.arrayContaining(['!dist/**', '!dist']),
		)
		expect(standalone['check-workspace']?.dependsOn).toEqual(['governance:check', 'compile'])
		expect(standalone['fix-workspace']?.command).toBe('pluxel lint --fix && vp check --fix')
		expect(standalone['verify:checks']?.dependsOn).toEqual(['compile'])

		const workspaceRoot = await fixture()
		await mkdir(join(workspaceRoot, 'host'), { recursive: true })
		await mkdir(join(workspaceRoot, 'packages/domain'), { recursive: true })
		await mkdir(join(workspaceRoot, 'packages/custom-build'), { recursive: true })
		await mkdir(join(workspaceRoot, 'plugins/alpha/project.inlang'), { recursive: true })
		await mkdir(join(workspaceRoot, 'scripts'), { recursive: true })
		await writeFile(
			join(workspaceRoot, 'pnpm-workspace.yaml'),
			'packages:\n  - host\n  - packages/*\n  - plugins/*\n',
		)
		await writeFile(
			join(workspaceRoot, 'host/package.json'),
			JSON.stringify({ name: '@demo/host', scripts: { build: 'vp run compile' } }),
		)
		await writeFile(
			join(workspaceRoot, 'packages/domain/package.json'),
			JSON.stringify({
				name: '@demo/domain',
				scripts: { build: 'vp run compile', test: 'vp run check-tests' },
			}),
		)
		await writeFile(
			join(workspaceRoot, 'packages/custom-build/package.json'),
			JSON.stringify({
				name: '@demo/custom-build',
				scripts: { build: 'node build.mjs', test: 'node test.mjs' },
			}),
		)
		await writeFile(
			join(workspaceRoot, 'plugins/alpha/package.json'),
			JSON.stringify({
				name: '@demo/alpha',
				scripts: { build: 'vp run compile', test: 'vp run check-tests' },
			}),
		)
		await writeFile(join(workspaceRoot, 'plugins/alpha/project.inlang/settings.json'), '{}')
		await writeFile(join(workspaceRoot, 'scripts/check-workspace-governance.mjs'), '')

		expect(await pluxelWorkspaceCompileTasks(workspaceRoot, { exclude: ['@demo/host'] })).toEqual([
			'@demo/custom-build#build',
			'@demo/domain#compile',
			'@demo/alpha#compile',
		])
		expect(await pluxelWorkspaceTestTasks(workspaceRoot)).toEqual([
			'@demo/custom-build#test',
			'@demo/domain#check-tests',
			'@demo/alpha#check-tests',
		])

		const wsTasks = await pluxelWorkspaceTasks({
			root: workspaceRoot,
			host: '@demo/host',
			extraBuildTasks: ['@demo/domain#compile'],
		})
		expect(wsTasks['verify:prep']?.dependsOn).toEqual([
			'@demo/alpha#prepare-i18n',
			'@demo/custom-build#build',
			'@demo/domain#compile',
			'@demo/alpha#compile',
		])
		expect(wsTasks['workspace:build']?.dependsOn).toEqual([
			'@demo/host#compile',
			'@demo/domain#compile',
		])
		expect(wsTasks['governance:check']?.command).toBe(
			'pluxel workspace doctor && node scripts/check-workspace-governance.mjs',
		)
		expect(wsTasks['fix-workspace']?.dependsOn).toEqual(['@demo/alpha#prepare-i18n'])

		const lint = pluxelOxlintConfig({
			ignorePatterns: ['custom/**'],
			rules: { 'eslint/no-console': 'error' },
		})
		expect(lint.options).toEqual({ typeAware: true, typeCheck: true })
		expect(lint.ignorePatterns).toEqual(expect.arrayContaining(['**/.pluxel/**', 'custom/**']))
		expect(lint.rules?.['import/namespace']).toEqual(['error', { allowComputed: true }])
		expect(lint.rules?.['typescript/no-unsafe-declaration-merging']).toBe('off')
		expect(lint.rules?.['unicorn/throw-new-error']).toBe('off')
		expect(lint.rules?.['jest/expect-expect']).toBe('off')
		expect(lint.rules?.['react/rules-of-hooks']).toBe('error')
		expect(lint.rules?.['react/set-state-in-effect']).toBe('off')
		expect(lint.rules?.['eslint/no-console']).toBe('error')
		expect(lint.jsPlugins).toBeUndefined()

		const withPluxel = pluxelOxlintConfig({ pluxel: { logging: false } })
		expect(withPluxel.jsPlugins).toEqual([
			{ name: 'pluxel', specifier: expect.stringMatching(/oxlint-plugin\.(?:ts|mjs)$/) },
		])
		expect(withPluxel.rules?.['pluxel/plugin-declaration']).toBe('error')
		expect(withPluxel.rules?.['pluxel/log-no-rendered-error']).toBe('off')
		expect('pluxel' in withPluxel).toBe(false)
	})

	it('follows bundled relative import() helpers without treating deferred packages as static imports', async () => {
		const root = await fixture()
		await writeFile(
			join(root, 'vite.config.ts'),
			`export const lazy = () => import('./lazy')
export const installed = () => import('@demo/domain')
export const resolved = () => import(import.meta.resolve('./heavy.ts'))`,
		)
		await writeFile(join(root, 'lazy.ts'), 'export const plugin = () => import(`./heavy`)')
		await writeFile(join(root, 'heavy.ts'), "export { plugin } from '@demo/domain'")
		const issues = await scanPackageViteConfig({
			root,
			dir: root,
			isRoot: true,
			manifest: {},
			builtWorkspaceNames: new Set(['@demo/domain']),
			parseSync,
		})
		expect(issues).toEqual([
			expect.stringContaining(
				'vite.config.ts -> lazy.ts -> heavy.ts statically imports built workspace package @demo/domain',
			),
		])
	})

	it('validates cold-checkout vite.config imports, devDependencies, i18n consistency, and pack.plugins array shape in checkPluxelWorkspace', async () => {
		const root = await fixture()
		await mkdir(join(root, 'host/web'), { recursive: true })
		await mkdir(join(root, 'packages/domain/src'), { recursive: true })
		await mkdir(join(root, 'plugins/alpha/project.inlang'), { recursive: true })
		await writeFile(join(root, 'pncat.config.ts'), 'export default {}\n')
		await writeFile(
			join(root, 'package.json'),
			JSON.stringify({
				name: 'demo-root',
				private: true,
				devDependencies: {
					'@pluxel/cli': 'catalog:pluxel',
					'@pluxel/rolldown': 'catalog:pluxel',
					'vite-plus': 'catalog:tooling',
				},
			}),
		)
		await writeFile(
			join(root, 'pnpm-workspace.yaml'),
			[
				'packages:',
				'  - host',
				'  - host/web',
				'  - packages/*',
				'  - plugins/*',
				'catalogs:',
				'  pluxel:',
				'    "@pluxel/cli": 1.1.0',
				'    "@pluxel/rolldown": 1.1.0',
				'  tooling:',
				'    vite-plus: 1.4.0',
				'',
			].join('\n'),
		)
		await writeFile(
			join(root, 'host/package.json'),
			JSON.stringify({
				name: '@demo/host',
				private: true,
				devDependencies: {
					'@pluxel/rolldown': 'catalog:pluxel',
					'vite-plus': 'catalog:tooling',
				},
			}),
		)
		await writeFile(
			join(root, 'host/web/package.json'),
			JSON.stringify({ name: '@demo/web', private: true }),
		)
		await writeFile(
			join(root, 'packages/domain/package.json'),
			JSON.stringify({
				name: '@demo/domain',
				scripts: { build: 'vp run compile' },
				devDependencies: {
					'@pluxel/rolldown': 'catalog:pluxel',
					'vite-plus': 'catalog:tooling',
				},
			}),
		)
		await writeFile(
			join(root, 'plugins/alpha/package.json'),
			JSON.stringify({
				name: '@demo/alpha',
				scripts: { build: 'vp run compile' },
				devDependencies: {
					'vite-plus': 'catalog:tooling',
				},
			}),
		)
		await writeFile(join(root, 'plugins/alpha/project.inlang/settings.json'), '{}')
		await writeFile(
			join(root, 'plugins/alpha/vite.config.ts'),
			[
				"import { defineConfig } from 'vite-plus'",
				"import { pluginPackage, pluxelMemberTasks } from '@pluxel/rolldown/config'",
				"import { something } from '@demo/domain'",
				'void something',
				'export default defineConfig({',
				"\tpack: { entry: ['src/index.ts'], plugins: pluginPackage() },",
				'\trun: { tasks: pluxelMemberTasks() },',
				'})',
				'',
			].join('\n'),
		)

		await expect(checkPluxelWorkspace(root)).rejects.toThrow(
			/statically imports built workspace package @demo\/domain; Vite\+ bundles relative helpers before compile tasks run/,
		)
		await expect(checkPluxelWorkspace(root)).rejects.toThrow(
			/without declaring @pluxel\/rolldown in plugins\/alpha\/package\.json/,
		)
		await expect(checkPluxelWorkspace(root)).rejects.toThrow(/pack\.plugins must be an array/)
		await expect(checkPluxelWorkspace(root)).rejects.toThrow(
			/does not declare i18n: true or a 'prepare-i18n' task/,
		)

		// Verify opt-out flags on the shared pure-Node scanner.
		const filteredIssues = await scanPackageViteConfig({
			root,
			dir: join(root, 'plugins/alpha'),
			isRoot: false,
			manifest: {
				name: '@demo/alpha',
				devDependencies: { 'vite-plus': 'catalog:tooling' },
			},
			builtWorkspaceNames: new Set(['@demo/domain']),
			parseSync,
			checkDirectDeps: false,
			checkI18nTask: false,
			checkPackPluginsArray: false,
		})
		expect(filteredIssues).toHaveLength(1)
		expect(filteredIssues[0]).toMatch(/statically imports built workspace package @demo\/domain/)

		// Fix all four violations and re-verify.
		await writeFile(
			join(root, 'plugins/alpha/package.json'),
			JSON.stringify({
				name: '@demo/alpha',
				scripts: { build: 'vp run compile' },
				devDependencies: {
					'@pluxel/rolldown': 'catalog:pluxel',
					'vite-plus': 'catalog:tooling',
				},
			}),
		)
		await writeFile(
			join(root, 'plugins/alpha/vite.config.ts'),
			[
				"import { defineConfig } from 'vite-plus'",
				"import { pluginPackage, pluxelMemberTasks } from '@pluxel/rolldown/config'",
				'export default defineConfig({',
				"\tpack: { entry: ['src/index.ts'], plugins: [pluginPackage()] },",
				'\trun: { tasks: pluxelMemberTasks({ i18n: true }) },',
				'})',
				'',
			].join('\n'),
		)
		expect(await checkPluxelWorkspace(root)).toBe(5)
	})

	it('loads built config and resolves the Oxlint plugin without loading any compiler', () => {
		const config = new URL('../dist/config.mjs', import.meta.url).href
		const output = execFileSync(
			process.execPath,
			[
				'--input-type=module',
				'-e',
				`
			import { registerHooks } from 'node:module'
			const heavy = new Set(['oxc-parser', 'oxc-resolver', 'tsrs', 'typescript', 'nf3', 'rolldown', 'vite'])
			registerHooks({
				resolve(specifier, context, next) {
					if (heavy.has(specifier.split('/')[0])) throw new Error('Loaded compiler: ' + specifier)
					return next(specifier, context)
				}
			})
			const { pluxelOxlintConfig } = await import(${JSON.stringify(config)})
			const lint = pluxelOxlintConfig({ pluxel: true })
			process.stdout.write(lint.rules['pluxel/plugin-declaration'])
		`,
			],
			{ encoding: 'utf8' },
		)
		expect(output).toBe('error')
	})
})
