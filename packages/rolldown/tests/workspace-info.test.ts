import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { nodeWorkspaceFs } from '../src/workspace/fs.ts'
import { definePluxelPluginPack, pluginPackage } from '@pluxel/rolldown'
import { crawlAbsoluteFiles } from '@pluxel/rolldown/workspace/fs'
import { loadWorkspaceInfo } from '@pluxel/rolldown/workspace/info'
import {
	definePluxelOxlintConfig,
	definePluxelPluginTasks,
	definePluxelStandalonePluginConfig,
	PLUXEL_TASK_UNTRACKED_ENV,
} from '@pluxel/rolldown/workspace/starter'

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

describe('shared workspace and plugin presets', () => {
	it('enables dts, attaches pluginPackage, and preserves native overrides in definePluxelPluginPack', () => {
		const defaults = definePluxelPluginPack({ entry: { index: 'src/index.ts' } })
		expect(defaults).toMatchObject({
			tsconfig: './tsconfig.json',
			entry: { index: 'src/index.ts' },
			dts: true,
			format: ['esm'],
			sourcemap: false,
			clean: true,
			minify: true,
			treeshake: true,
		})
		expect(Array.isArray(defaults.plugins)).toBe(true)
		expect((defaults.plugins as Array<{ name?: string }>).map((p) => p.name)).toEqual([
			'pluxel:plugin-package',
		])

		const customPlugin = { name: 'custom:test' }
		const withCustom = definePluxelPluginPack({
			dts: false,
			sourcemap: true,
			plugins: [customPlugin],
			pluxel: { workbench: false },
		})
		expect(withCustom).toMatchObject({
			dts: false,
			sourcemap: true,
		})
		expect(withCustom).not.toHaveProperty('pluxel')
		expect(Array.isArray(withCustom.plugins)).toBe(true)
		expect((withCustom.plugins as unknown[]).flat()).toHaveLength(2)

		const explicitPkg = pluginPackage({ workbench: false })
		const withExplicit = definePluxelPluginPack({ plugins: [explicitPkg, customPlugin] })
		expect(withExplicit.plugins).toEqual([explicitPkg, customPlugin])

		expect(() =>
			definePluxelPluginPack({ plugins: [explicitPkg], pluxel: { workbench: false } }),
		).toThrow(/Cannot combine `pluxel` preset options with an explicit `pluginPackage\(\)`/)
	})

	it('keeps plugin check-tests decoupled from self compile and preserves native standalone and oxlint overrides', () => {
		const tasks = definePluxelPluginTasks({ testPrerequisites: ['api:check'] })
		expect(tasks['check-tests']?.dependsOn).not.toContain('compile')
		expect(tasks['check-tests']?.dependsOn).toContain('api:check')
		expect(
			typeof tasks['check-tests']?.cache === 'object'
				? tasks['check-tests'].cache.untrackedEnv
				: [],
		).toEqual(expect.arrayContaining([...PLUXEL_TASK_UNTRACKED_ENV]))
		expect(typeof tasks.compile?.cache === 'object' ? tasks.compile.cache.input : []).toEqual(
			expect.arrayContaining(['!dist/**', '!web/dist/**']),
		)

		const standalone = definePluxelStandalonePluginConfig()
		expect(standalone.lint?.options).toMatchObject({ typeAware: true, typeCheck: true })
		const standaloneTasks = standalone.run?.tasks as Record<
			string,
			{ command?: string | string[]; dependsOn?: unknown[] }
		>
		expect(standaloneTasks['check-tests']?.dependsOn).toBeUndefined()
		expect(standaloneTasks['verify:checks']?.dependsOn).toEqual(['compile'])
		expect(standaloneTasks['verify:checks']?.command).toBe(
			'vp fmt --check && vp lint --type-aware --type-check',
		)

		const customizedStandalone = definePluxelStandalonePluginConfig({
			pluxel: { i18n: true, testDependsOnSelfCompile: true },
			staged: { '*.ts': 'vp fmt --write' },
			run: {
				tasks: {
					'api:check': { command: 'node check.mjs', cache: false },
				},
			},
		})
		expect(customizedStandalone).not.toHaveProperty('pluxel')
		expect(customizedStandalone.staged).toEqual({ '*.ts': 'vp fmt --write' })
		const customizedTasks = customizedStandalone.run?.tasks as Record<
			string,
			{ command?: string | string[]; dependsOn?: unknown[] }
		>
		expect(customizedTasks['prepare-i18n']?.command).toBe('pluxel i18n')
		expect(customizedTasks['check-tests']?.dependsOn).toEqual(['prepare-i18n', 'compile'])
		expect(customizedTasks['api:check']?.command).toBe('node check.mjs')

		const baseLint = { rules: { 'eslint/no-debugger': 'error' as const } }
		const lint = definePluxelOxlintConfig({
			extends: [baseLint],
			globals: { CustomGlobal: 'readonly' },
			settings: { react: { version: '19' } },
			ignorePatterns: ['custom/**'],
			rules: { 'eslint/no-console': 'error' },
		})
		expect(lint.extends).toEqual([baseLint])
		expect(lint.globals).toEqual({ CustomGlobal: 'readonly' })
		expect(lint.settings).toEqual({ react: { version: '19' } })
		expect(lint.ignorePatterns).toContain('custom/**')
		expect(lint.rules?.['eslint/no-console']).toBe('error')
		expect(lint.rules?.['react/rules-of-hooks']).toBe('error')
	})
})
