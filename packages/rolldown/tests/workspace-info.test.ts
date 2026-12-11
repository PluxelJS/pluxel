import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { nodeWorkspaceFs } from '../src/workspace/fs.ts'
import { definePluxelPluginPack } from '@pluxel/rolldown'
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
	it('disables redundant dts and sourcemap emission in definePluxelPluginPack by default while preserving overrides', () => {
		const defaults = definePluxelPluginPack({ entry: { index: 'src/index.ts' } })
		expect(defaults).toMatchObject({
			tsconfig: './tsconfig.json',
			entry: { index: 'src/index.ts' },
			dts: false,
			format: ['esm'],
			sourcemap: false,
			clean: true,
			minify: true,
			treeshake: true,
		})
		expect(definePluxelPluginPack({ dts: true, sourcemap: true })).toMatchObject({
			dts: true,
			sourcemap: true,
		})
	})

	it('keeps plugin check-tests decoupled from self compile and tracks worker env as untracked', () => {
		const tasks = definePluxelPluginTasks({ testPrerequisites: ['api:check'] })
		expect(tasks['check-tests']?.dependsOn).not.toContain('compile')
		expect(tasks['check-tests']?.dependsOn).toContain('api:check')
		expect(
			typeof tasks['check-tests']?.cache === 'object'
				? tasks['check-tests'].cache.untrackedEnv
				: [],
		).toEqual(expect.arrayContaining([...PLUXEL_TASK_UNTRACKED_ENV]))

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

		const lint = definePluxelOxlintConfig({
			ignorePatterns: ['custom/**'],
			rules: { 'eslint/no-console': 'error' },
		})
		expect(lint.ignorePatterns).toContain('custom/**')
		expect(lint.rules?.['eslint/no-console']).toBe('error')
		expect(lint.rules?.['react/rules-of-hooks']).toBe('error')
	})
})
