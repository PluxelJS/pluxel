import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { createPluginDependencyMetadataHook } from '../src/cli/plugin-metadata'
import { readWorkbenchCapnwebPackage } from '@pluxel/workbench/internal/transport'
import { validateWorkbenchCapnwebPeer } from '../src/cli/workbench-peer'
import { installedSharedRuntimeVersion, sharedRuntimes } from '@pluxel/host/internal/shared-runtime'

const roots: string[] = []

afterEach(async () => {
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function fixture(
	options: {
		peer?: string
		dev?: string
		installed?: string
		host?: string
		privateRpc?: boolean
	} = {},
) {
	const root = await mkdtemp(join(tmpdir(), 'pluxel-workbench-peer-'))
	roots.push(root)
	const put = async (path: string, content: string) => {
		const file = join(root, path)
		await mkdir(dirname(file), { recursive: true })
		await writeFile(file, content)
	}
	const writeCapnweb = async (directory: string, version: string) => {
		await put(
			`${directory}/package.json`,
			JSON.stringify({
				name: 'capnweb',
				version,
				type: 'module',
				exports: './index.js',
			}),
		)
		await put(`${directory}/index.js`, 'export class RpcTarget {}')
	}
	await put(
		'node_modules/@pluxel/host/package.json',
		JSON.stringify({
			name: '@pluxel/host',
			version: '0.1.0',
			exports: { '.': './index.js', './package.json': './package.json' },
		}),
	)
	await put('node_modules/@pluxel/host/index.js', 'export {}')
	await writeCapnweb('node_modules/@pluxel/host/node_modules/capnweb', options.host ?? '0.12.0')
	if (options.installed) {
		await writeCapnweb('plugin/node_modules/capnweb', options.installed)
	} else {
		await mkdir(join(root, 'plugin/node_modules'), { recursive: true })
		await symlink(
			join(root, 'node_modules/@pluxel/host/node_modules/capnweb'),
			join(root, 'plugin/node_modules/capnweb'),
			'dir',
		)
	}
	await put('pnpm-workspace.yaml', 'catalogs:\n  prod:\n    capnweb: 0.12.0\n')
	const packageJsonPath = join(root, 'plugin/package.json')
	await put(
		'plugin/package.json',
		JSON.stringify({
			name: options.privateRpc ? '@fixture/private-rpc' : '@fixture/view',
			version: '1.0.0',
			peerDependencies: {
				'@pluxel/core': '^1.1.0',
				...(options.peer ? { capnweb: options.peer } : {}),
			},
			devDependencies: options.dev ? { capnweb: options.dev } : {},
		}),
	)
	return { root, packageJsonPath }
}

it('admits an exact catalog peer and development version matching the Host copy', async () => {
	const { packageJsonPath } = await fixture({ peer: 'catalog:prod', dev: 'catalog:prod' })
	await expect(validateWorkbenchCapnwebPeer(packageJsonPath)).resolves.toBe('0.12.0')
})

it('validates the installed Host owner without requiring its runtime build', async () => {
	const { root, packageJsonPath } = await fixture({ peer: 'catalog:prod', dev: 'catalog:prod' })
	await rm(join(root, 'node_modules/@pluxel/host/index.js'))
	await expect(validateWorkbenchCapnwebPeer(packageJsonPath)).resolves.toBe('0.12.0')
})

it('reports the owner, declarations, actual copy and supported version before package publication', async () => {
	const { packageJsonPath } = await fixture({ peer: '^0.12.0', dev: '0.12.0', installed: '0.13.0' })
	await expect(validateWorkbenchCapnwebPeer(packageJsonPath)).rejects.toThrow(
		/@fixture\/view.*peerDependencies.capnweb \^0\.12\.0, devDependencies.capnweb 0\.12\.0; resolved 0\.13\.0.*Host capnweb supports 0\.12\.0/,
	)
})

it('allows an equal version in an author install that may resolve through the host when deployed', async () => {
	const { packageJsonPath } = await fixture({ peer: '0.12.0', dev: '0.12.0', installed: '0.12.0' })
	await expect(validateWorkbenchCapnwebPeer(packageJsonPath)).resolves.toBe('0.12.0')
})

it('takes the supported version from the installed Workbench dependency', async () => {
	const { packageJsonPath } = await fixture({ host: '0.13.0', peer: '0.12.0', dev: '0.12.0' })
	await expect(validateWorkbenchCapnwebPeer(packageJsonPath)).rejects.toThrow(
		/Host capnweb supports 0\.13\.0/,
	)
})

it('does not apply the Workbench peer policy to a package with private RPC only', async () => {
	const { packageJsonPath } = await fixture({ privateRpc: true, installed: '0.13.0' })
	const hook = createPluginDependencyMetadataHook({
		packageJsonPath,
		workbenchArtifacts: true,
		log: () => undefined,
		collectPlugins: () => new Map(),
		collectWorkbenchTargets: async () => false,
	})
	await hook(
		{ outDir: join(dirname(packageJsonPath), 'dist') } as Parameters<typeof hook>[0],
		new AbortController().signal,
	)
	const manifest = JSON.parse(await readFile(packageJsonPath, 'utf8')) as {
		peerDependencies?: Record<string, string>
		pluxel?: { workbenchCapnweb?: string }
	}
	expect(manifest.peerDependencies?.capnweb).toBeUndefined()
	expect(manifest.pluxel?.workbenchCapnweb).toBeUndefined()
})

it('reports the Workbench publication fact and its removal without writing package.json', async () => {
	const { packageJsonPath } = await fixture({ peer: '0.12.0', dev: '0.12.0' })
	const original = await readFile(packageJsonPath, 'utf8')
	const logs: string[] = []
	let publishes = true
	const hook = createPluginDependencyMetadataHook({
		packageJsonPath,
		workbenchArtifacts: true,
		log: (message) => logs.push(String(message)),
		collectPlugins: () => new Map(),
		collectWorkbenchTargets: async () => publishes,
	})
	await hook(
		{ outDir: join(dirname(packageJsonPath), 'dist') } as Parameters<typeof hook>[0],
		new AbortController().signal,
	)
	expect(logs).toContainEqual(
		expect.stringContaining('Declare pluxel.workbenchCapnweb as "0.12.0"'),
	)
	expect(await readFile(packageJsonPath, 'utf8')).toBe(original)
	publishes = false
	const declared = JSON.stringify({
		...JSON.parse(original),
		pluxel: { workbenchCapnweb: '0.12.0' },
	})
	await writeFile(packageJsonPath, declared)
	await hook(
		{ outDir: join(dirname(packageJsonPath), 'dist') } as Parameters<typeof hook>[0],
		new AbortController().signal,
	)
	expect(logs).toContainEqual(expect.stringContaining('Remove the stale pluxel.workbenchCapnweb'))
	expect(await readFile(packageJsonPath, 'utf8')).toBe(declared)
})

it('reports malformed selected publisher JSON with its path and parse cause', async () => {
	const { packageJsonPath } = await fixture({ peer: '0.12.0', dev: '0.12.0' })
	await writeFile(packageJsonPath, '{')
	expect(() =>
		readWorkbenchCapnwebPackage(join(dirname(packageJsonPath), 'index.js')),
	).toThrowError(
		expect.objectContaining({
			message: expect.stringContaining(`Invalid JSON in package manifest ${packageJsonPath}`),
			cause: expect.any(SyntaxError),
		}),
	)
})

it('rejects an invalid selected manifest path instead of searching an ancestor', async () => {
	const { root } = await fixture({ peer: '0.12.0', dev: '0.12.0' })
	await writeFile(join(root, 'plugin/not-a-directory'), '')
	expect(() =>
		readWorkbenchCapnwebPackage(join(root, 'plugin/not-a-directory/index.js')),
	).toThrowError(
		expect.objectContaining({
			message: expect.stringContaining('plugin/not-a-directory/package.json'),
			cause: expect.objectContaining({ code: 'ENOTDIR' }),
		}),
	)
})

it('reports a malformed selected workspace catalog with its path and parse cause', async () => {
	const { root, packageJsonPath } = await fixture({ peer: 'catalog:prod', dev: 'catalog:prod' })
	const workspaceFile = join(root, 'pnpm-workspace.yaml')
	await writeFile(workspaceFile, 'catalogs: [')
	await expect(validateWorkbenchCapnwebPeer(packageJsonPath)).rejects.toMatchObject({
		message: expect.stringContaining(`Cannot parse workspace catalog ${workspaceFile}`),
		cause: expect.any(Error),
	})
})

it('reports an unreadable selected workspace catalog instead of falling back', async () => {
	const { root, packageJsonPath } = await fixture({ peer: 'catalog:prod', dev: 'catalog:prod' })
	const workspaceFile = join(root, 'pnpm-workspace.yaml')
	await rm(workspaceFile)
	await mkdir(workspaceFile)
	await expect(validateWorkbenchCapnwebPeer(packageJsonPath)).rejects.toMatchObject({
		message: expect.stringContaining(`Cannot read workspace catalog ${workspaceFile}`),
		cause: expect.objectContaining({ code: 'EISDIR' }),
	})
})

it('reports the selected static package manifest rather than searching an ancestor', async () => {
	const { root } = await fixture()
	const manifest = join(root, 'plugin/node_modules/capnweb/package.json')
	await rm(manifest)
	await mkdir(manifest)
	expect(() =>
		installedSharedRuntimeVersion(
			join(root, 'plugin/node_modules/capnweb/index.js'),
			sharedRuntimes.workbenchCapnweb,
		),
	).toThrow(
		expect.objectContaining({
			message: expect.stringContaining(`Cannot read package manifest ${manifest}`),
			cause: expect.objectContaining({ code: 'EISDIR' }),
		}),
	)
})
