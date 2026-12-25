import { runAgentCommand } from './helpers/agent-command'
import { listHosts } from '@pluxel/agent-sdk'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createDevFixture } from './helpers/dev-fixture'
import { connectDevProject, resolveDevSelection, resolveDevProject } from '../src/client/project'

const cleanup: Array<() => Promise<void>> = []

afterEach(async () => {
	vi.unstubAllEnvs()
	vi.restoreAllMocks()
	for (const dispose of cleanup.splice(0).toReversed()) await dispose()
})

async function workspace(config: unknown = 'web') {
	const directory = await mkdtemp(resolve(tmpdir(), 'px-project-'))
	cleanup.push(() => rm(directory, { recursive: true, force: true }))
	const root = resolve(directory, 'workspace')
	const web = resolve(root, 'web')
	await mkdir(web, { recursive: true })
	await writeFile(resolve(root, 'package.json'), JSON.stringify({ pluxel: { dev: config } }))
	await writeFile(resolve(root, 'pnpm-workspace.yaml'), 'packages: []\n')
	return { directory, root, web }
}

async function consoleInstance(root: string, reportedRoot?: string) {
	const fixture = await createDevFixture({
		root,
		reported: reportedRoot === undefined ? undefined : { root: reportedRoot },
	})
	cleanup.push(() => fixture.close())
	return { instance: fixture.instance, requests: fixture.requests }
}

describe('development targets', () => {
	it('resolves a single string pluxel.dev root from cwd or declaring package root', async () => {
		const project = await workspace('web')
		vi.spyOn(process, 'cwd').mockReturnValue(project.web)
		expect(await resolveDevProject({})).toEqual({
			workspace: project.root,
			root: project.web,
		})
		expect(await resolveDevProject({ root: project.root })).toEqual({
			workspace: project.root,
			root: project.web,
		})
		await expect(resolveDevProject({ root: project.root, profile: 'app' })).rejects.toMatchObject({
			code: 'invalid_project',
		})
	})

	it('treats explicit --root without --profile as authoritative instead of hijacking via ancestor pluxel.dev', async () => {
		const project = await workspace('web')
		const otherApp = resolve(project.root, 'other-app')
		await mkdir(otherApp, { recursive: true })
		expect(await resolveDevProject({ root: otherApp })).toEqual({
			workspace: project.root,
			root: otherApp,
		})
		// Passing --profile explicitly walks up to resolve the ancestor's named target
		const named = await workspace({ app: 'web', api: '.' })
		const nested = resolve(named.root, 'packages/foo')
		await mkdir(nested, { recursive: true })
		expect(await resolveDevProject({ root: nested })).toEqual({
			workspace: named.root,
			root: nested,
		})
		expect(await resolveDevProject({ root: nested, profile: 'app' })).toEqual({
			workspace: named.root,
			root: named.web,
			profile: 'app',
		})
	})

	it('reports structured dev_unavailable when explicit root does not exist', async () => {
		const project = await workspace('web')
		await expect(
			resolveDevProject({ root: resolve(project.root, 'does-not-exist') }),
		).rejects.toMatchObject({ code: 'dev_unavailable' })
	})

	it('requires explicit selection for multiple named targets without a default', async () => {
		const project = await workspace({
			admin: 'web',
			api: '.',
		})
		await expect(resolveDevProject({ root: project.root })).rejects.toMatchObject({
			code: 'invalid_project',
		})
		expect(await resolveDevProject({ root: project.root, profile: 'api' })).toEqual({
			workspace: project.root,
			root: project.root,
			profile: 'api',
		})
		await expect(
			resolveDevProject({ root: project.root, profile: 'missing' }),
		).rejects.toMatchObject({ code: 'invalid_project' })
	})

	it('uses explicit profile before default, and excludes default from profile candidates', async () => {
		const project = await workspace({
			default: 'app',
			app: 'web',
			preview: '.',
		})
		expect(await resolveDevProject({ root: project.root })).toEqual({
			workspace: project.root,
			root: project.web,
			profile: 'app',
		})
		expect(await resolveDevProject({ root: project.root, profile: 'preview' })).toEqual({
			workspace: project.root,
			root: project.root,
			profile: 'preview',
		})
		await expect(
			resolveDevProject({ root: project.root, profile: 'default' }),
		).rejects.toMatchObject({ code: 'invalid_project' })
	})

	it.each(['missing', '', ' app ', 1, null, { root: 'web' }])(
		'rejects malformed default even with explicit profile (%j)',
		async (value) => {
			const project = await workspace({ default: value, app: '.' })
			for (const profile of [undefined, 'app']) {
				await expect(resolveDevProject({ root: project.root, profile })).rejects.toMatchObject({
					code: 'invalid_project',
				})
			}
		},
	)

	it('infers a sole named target from cwd', async () => {
		const project = await workspace({ app: '.' })
		vi.spyOn(process, 'cwd').mockReturnValue(project.web)
		expect(await resolveDevProject({})).toEqual({
			workspace: project.root,
			root: project.root,
			profile: 'app',
		})
	})

	it.each([
		'',
		' ',
		'/absolute',
		'web\n',
		42,
		null,
		{},
		{ default: 'app' },
		{ targets: { app: 'web' } },
		{ app: {} },
		{ app: { root: 'web' } },
		{ app: { root: 'web', command: 'vp dev' } },
		{ app: { pitchfork: 'server' } },
		{ app: { scripts: false } },
		{ app: '/absolute' },
		{ app: '' },
		{ app: ' ' },
		{ app: 42 },
		{ app: 'web\n' },
		{ 'bad/profile': 'web' },
	])('rejects invalid declarations %#', async (config) => {
		const project = await workspace(config)
		await expect(resolveDevProject({ root: project.root })).rejects.toMatchObject({
			code: 'invalid_project',
		})
	})

	it('validates unselected profiles too', async () => {
		const project = await workspace({
			app: 'web',
			broken: '',
		})
		await expect(resolveDevProject({ root: project.root, profile: 'app' })).rejects.toMatchObject({
			code: 'invalid_project',
		})
	})

	it('falls back to the nearest package from cwd when no declaration exists', async () => {
		const project = await workspace()
		await writeFile(resolve(project.root, 'package.json'), '{}')
		await writeFile(resolve(project.web, 'package.json'), '{}')
		await mkdir(resolve(project.web, 'src'))
		vi.spyOn(process, 'cwd').mockReturnValue(resolve(project.web, 'src'))
		expect(await resolveDevProject({})).toEqual({ workspace: project.web, root: project.web })
	})

	it('keeps an explicit root exact without a declaration', async () => {
		const project = await workspace()
		await writeFile(resolve(project.root, 'package.json'), '{}')
		await mkdir(resolve(project.web, 'src'))
		const start = resolve(project.web, 'src')
		expect(await resolveDevProject({ root: start })).toEqual({
			workspace: project.root,
			root: start,
		})
		await expect(resolveDevProject({ root: start, profile: 'app' })).rejects.toMatchObject({
			code: 'invalid_project',
		})
	})

	it.each(['.git', 'pnpm-workspace.yaml'])(
		'does not inherit a declaration across %s',
		async (boundary) => {
			const project = await workspace()
			const nested = resolve(project.root, 'separate-repository')
			const start = resolve(nested, 'src')
			await mkdir(start, { recursive: true })
			await writeFile(
				resolve(nested, boundary),
				boundary === '.git' ? 'gitdir: elsewhere\n' : 'packages: []\n',
			)
			vi.spyOn(process, 'cwd').mockReturnValue(start)
			expect(await resolveDevProject({})).toEqual({ workspace: start, root: start })
		},
	)

	it.each(['relative', 'symlink'])(
		'rejects a root escaping its declaration through %s',
		async (escape) => {
			const target = escape === 'relative' ? '../outside' : 'linked'
			const project = await workspace(target)
			const outside = resolve(project.directory, 'outside')
			await mkdir(outside)
			if (escape === 'symlink') await symlink(outside, resolve(project.root, 'linked'))
			await expect(resolveDevProject({ root: project.root })).rejects.toMatchObject({
				code: 'invalid_project',
			})
		},
	)

	it('preserves explicit instance selection on the resolved root', async () => {
		const project = await workspace('web')
		expect(await resolveDevSelection({ root: project.root, instance: 'chosen' })).toEqual({
			root: project.web,
			instance: 'chosen',
			project: { workspace: project.root, root: project.web },
		})
	})
})

describe('local discovery', () => {
	it('selects distinct profiles pointing to separate Vite roots', async () => {
		const project = await workspace({
			first: 'web',
			second: '.',
		})
		const first = await consoleInstance(project.web)
		const second = await consoleInstance(project.root)
		vi.stubEnv('PATH', '')
		expect(await connectDevProject({ root: project.root, profile: 'first' })).toEqual(
			first.instance,
		)
		expect(await connectDevProject({ root: project.root, profile: 'second' })).toEqual(
			second.instance,
		)
		await expect(
			connectDevProject({
				root: project.root,
				profile: 'first',
				instance: second.instance.instanceId,
			}),
		).rejects.toMatchObject({ code: 'dev_unavailable' })
	})

	it('requires instance selection when multiple consoles share a Vite root', async () => {
		const project = await workspace('web')
		vi.stubEnv('PATH', '')
		const first = await consoleInstance(project.web)
		const second = await consoleInstance(project.web)
		await expect(connectDevProject({ root: project.root })).rejects.toMatchObject({
			code: 'ambiguous_instance',
			candidates: expect.arrayContaining([
				expect.objectContaining({ instanceId: first.instance.instanceId }),
				expect.objectContaining({ instanceId: second.instance.instanceId }),
			]),
		})
		expect(
			await connectDevProject({ root: project.root, instance: second.instance.instanceId }),
		).toEqual(second.instance)
	})

	it('requires the handshake to confirm discovery root identity', async () => {
		const project = await workspace('web')
		await consoleInstance(project.web, project.root)
		await expect(connectDevProject({ root: project.root })).rejects.toMatchObject({
			code: 'protocol_mismatch',
		})
	})

	it('routes nested package declarations by nearest pluxel.dev and explicit root', async () => {
		const project = await workspace('web')
		const admin = resolve(project.root, 'admin')
		await mkdir(admin, { recursive: true })
		await writeFile(resolve(admin, 'package.json'), JSON.stringify({ pluxel: { dev: '.' } }))
		const outer = await consoleInstance(project.web)
		const inner = await consoleInstance(admin)
		vi.stubEnv('PATH', '')
		const output: string[] = []
		vi.spyOn(console, 'log').mockImplementation((value) => {
			output.push(String(value))
		})
		vi.spyOn(process.stderr, 'write').mockReturnValue(true)
		const file = resolve(project.web, 'task.ts')
		await writeFile(file, 'export default () => null')
		const discovery = await listHosts({ root: project.root })
		expect(discovery.instances.map((instance) => instance.instanceId)).toEqual([
			outer.instance.instanceId,
		])
		for (const args of [
			['run-script', file],
			['control-hmr', 'pause'],
		]) {
			await runAgentCommand([...args, '--root', project.root])
			expect(JSON.parse(output.pop()!)).toMatchObject({
				ok: true,
				value: { run: { instanceId: outer.instance.instanceId } },
			})
		}
		expect(await connectDevProject({ root: project.root })).toEqual(outer.instance)
		expect(await connectDevProject({ root: admin })).toEqual(inner.instance)
		await expect(
			connectDevProject({ root: project.root, instance: inner.instance.instanceId }),
		).rejects.toMatchObject({ code: 'dev_unavailable' })
		await expect(
			connectDevProject({ root: admin, instance: outer.instance.instanceId }),
		).rejects.toMatchObject({ code: 'dev_unavailable' })
	})
})
