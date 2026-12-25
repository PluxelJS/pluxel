import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { WORKBENCH_CONTENT_ARTIFACT_FILE, parseWorkbenchContentSet } from '@pluxel/core/internal'
import { build } from 'vite-plus/pack'
import { expect, it } from 'vitest'
import { pluxelApplication } from '../src/index.ts'
import { readWorkbenchFederationDeploymentInventory } from '../src/workbench/artifact.ts'
import { readWorkbenchContentDeploymentInventory } from '../src/workbench/content-artifact.ts'
import { linkPublishedWorkspacePackages } from './_helpers/published-workspace.ts'

const exec = promisify(execFile)

async function put(root: string, path: string, value: string): Promise<void> {
	const file = join(root, path)
	await mkdir(dirname(file), { recursive: true })
	await writeFile(file, value)
}

async function linkDependencies(root: string): Promise<void> {
	await linkPublishedWorkspacePackages(
		root,
		['core', 'host', 'services', 'commands', 'workbench'],
		{ stubWorkbenchPublic: true },
	)
	for (const name of [
		'capnweb',
		'react',
		'react-dom',
		'@mantine/core',
		'@mantine/hooks',
		'@types/react',
		'@types/react-dom',
	]) {
		await mkdir(dirname(join(root, 'node_modules', name)), { recursive: true })
		await symlink(
			fileURLToPath(new URL(`../../workbench/node_modules/${name}/`, import.meta.url)),
			join(root, 'node_modules', name),
			'dir',
		)
	}
	await symlink(
		fileURLToPath(new URL('../node_modules/@types/node/', import.meta.url)),
		join(root, 'node_modules/@types/node'),
		'dir',
	)
	const { version: capnwebVersion } = JSON.parse(
		await readFile(join(root, 'node_modules/capnweb/package.json'), 'utf8'),
	) as { version: string }
	await put(
		root,
		'package.json',
		JSON.stringify({
			name: '@example/standalone-workbench-selection',
			type: 'module',
			exports: { '.': './owners.ts' },
			dependencies: { capnweb: capnwebVersion },
			peerDependencies: { capnweb: capnwebVersion },
		}),
	)
	await put(
		root,
		'tsconfig.json',
		JSON.stringify({
			extends: fileURLToPath(new URL('../../../tsconfig.json', import.meta.url)),
			compilerOptions: {
				composite: false,
				noEmit: false,
				strict: true,
				target: 'ES2024',
				module: 'ESNext',
				moduleResolution: 'Bundler',
				jsx: 'react-jsx',
				lib: ['ES2024', 'DOM', 'DOM.Iterable', 'ESNext.Disposable'],
				types: ['node', 'react'],
				experimentalDecorators: true,
			},
			include: ['owners.ts', 'panel.tsx', '.pluxel/workbench-generated'],
		}),
	)
}

async function buildApplication(root: string): Promise<void> {
	const previous = process.env.PLUXEL_SELECTION_BUILD_GUARD
	process.env.PLUXEL_SELECTION_BUILD_GUARD = '1'
	try {
		const { bundles } = await build({
			cwd: root,
			entry: 'app.ts',
			minify: false,
			report: false,
			logLevel: 'silent',
			plugins: [pluxelApplication({ delivery: 'standalone', variant: 'workbench' })],
			config: false,
		})
		await Promise.all(bundles.map((bundle) => bundle[Symbol.asyncDispose]()))
	} finally {
		if (previous === undefined) delete process.env.PLUXEL_SELECTION_BUILD_GUARD
		else process.env.PLUXEL_SELECTION_BUILD_GUARD = previous
	}
}

async function assertRuntimeCatalog(root: string, names: readonly string[]): Promise<void> {
	const runtime = await exec(
		process.execPath,
		[
			'--input-type=module',
			'-e',
			`
import assert from 'node:assert/strict'
const application = await import(${JSON.stringify(pathToFileURL(join(root, 'dist/app.mjs')).href)})
try {
 const host = globalThis.__selectionHost
 const expected = ${JSON.stringify(names)}
 assert.deepEqual(host.catalog().entries.map(entry => entry.address.exportName).sort(), expected)
 const { statuses } = await host.status()
 assert.deepEqual(statuses.filter(node => node.lifecycleState === 'running').map(node => node.rootExportName).sort(), expected)
} finally { await application.stop() }
console.log('SELECTION_RUNTIME_CLOSED')
`,
		],
		{ timeout: 30_000, maxBuffer: 4 * 1024 * 1024 },
	)
	expect(runtime.stdout).toContain('SELECTION_FACTORY_EVALUATED')
	expect(runtime.stdout).toContain('SELECTION_RUNTIME_CLOSED')
}

it('selects official Services artifacts for explicit Vault administration', async () => {
	const root = await mkdtemp(join(tmpdir(), 'pluxel-standalone-services-selection-'))
	try {
		await linkDependencies(root)
		await put(
			root,
			'app.ts',
			`
import { defineHostApplication, plugin } from '@pluxel/host'
import { servicesPreset } from '@pluxel/services/preset'
import { VaultAdminPlugin } from '@pluxel/services/plugins'
export default defineHostApplication(async startup => {
 if (process.env.PLUXEL_SELECTION_BUILD_GUARD === '1') throw new Error('SELECTION_FACTORY_EVALUATED')
 process.stdout.write('SELECTION_FACTORY_EVALUATED\\n')
 return {
  name: 'services-selection',
  plugins: [plugin(VaultAdminPlugin, { autoStart: true })],
  services: await servicesPreset(startup),
  coreConfig: { vault: { backend: 'bindings' } },
  prepare: ({ host }) => { globalThis.__selectionHost = host },
 }
})
`,
		)
		await buildApplication(root)
		const inventory = await readWorkbenchFederationDeploymentInventory(join(root, 'dist'))
		const content = await readWorkbenchContentDeploymentInventory(join(root, 'dist/workbench'))
		expect(inventory.producers.map(({ plan }) => plan.definition.exportName)).toEqual([
			'VaultAdminPlugin',
		])
		expect(content.entries).toEqual([])
		const artifactDirectories = await readdir(join(root, 'dist/workbench'))
		expect(
			artifactDirectories.filter((name) => name.startsWith('pluxel_workbench_')).sort(),
		).toEqual(inventory.producers.map(({ plan }) => plan.producer).sort())
		const dependency = await readWorkbenchFederationDeploymentInventory(
			fileURLToPath(new URL('../../services/dist/', import.meta.url)),
		)
		const expected = dependency.producers.find(
			({ plan }) => plan.definition.exportName === 'VaultAdminPlugin',
		)
		expect(expected).toBeDefined()
		expect(inventory.producers).toEqual([expected])
		for (const producer of inventory.producers) {
			await expect(
				readFile(join(root, 'dist', producer.artifactRoot, 'mf-manifest.json')),
			).resolves.toEqual(
				await readFile(
					fileURLToPath(
						new URL(
							`../../services/dist/${producer.artifactRoot}/mf-manifest.json`,
							import.meta.url,
						),
					),
				),
			)
		}
		await rm(join(root, 'app.ts'))
		await assertRuntimeCatalog(root, ['VaultAdminPlugin'])
	} finally {
		await rm(root, { recursive: true, force: true })
	}
}, 90_000)

it('compiles only the selected producer and Content without dragging unselected Services or sibling Plugins', async () => {
	const root = await mkdtemp(join(tmpdir(), 'pluxel-standalone-source-selection-'))
	try {
		await linkDependencies(root)
		await put(root, 'panel.tsx', 'export default function Panel(): null { return null }\n')
		await put(root, 'guide.md', '# Selected guide\n')
		await put(
			root,
			'owners.ts',
			`
import { definePluginRef, defineServiceRef, BasePlugin, Plugin } from '@pluxel/core'
import { workbench } from '@pluxel/workbench'
import { RpcTarget } from 'capnweb'
import type { Workbench } from '@pluxel/workbench'
const WorkbenchRef = defineServiceRef<Workbench>()
const SelectedRef = definePluginRef<SelectedPlugin>()
const UnselectedRef = definePluginRef<UnselectedPlugin>()
export const SelectedWorkbench = workbench.define({
 owner: SelectedRef,
 moduleUrl: import.meta.url,
 entries: {
  settings: workbench.view({ renderer: './panel.tsx', placement: { kind: 'tab', label: 'Selected' } }),
  guide: workbench.content({ document: './guide.md', placement: { kind: 'tab', label: 'Selected guide' } }),
 },
})
export const UnselectedWorkbench = workbench.define({
 owner: UnselectedRef,
 moduleUrl: import.meta.url,
 entries: {
  settings: workbench.view({ renderer: './unselected-panel.tsx', placement: { kind: 'tab', label: 'Unselected' } }),
  guide: workbench.content({ document: './unselected-guide.md', placement: { kind: 'tab', label: 'Unselected guide' } }),
 },
})
@Plugin()
export class SelectedPlugin extends BasePlugin {
 init() { this.ctx.service(WorkbenchRef)?.publish(SelectedWorkbench, { settings: () => new RpcTarget() }) }
}
@Plugin()
export class UnselectedPlugin extends BasePlugin {
 init() { this.ctx.service(WorkbenchRef)?.publish(UnselectedWorkbench, { settings: () => new RpcTarget() }) }
}
`,
		)
		await put(
			root,
			'app.ts',
			`
import { plugin, defineHostApplication } from '@pluxel/host'
import { servicesPreset } from '@pluxel/services/preset'
import { SelectedPlugin } from './owners.ts'
export default defineHostApplication(async startup => {
 if (process.env.PLUXEL_SELECTION_BUILD_GUARD === '1') throw new Error('SELECTION_FACTORY_EVALUATED')
 process.stdout.write('SELECTION_FACTORY_EVALUATED\\n')
 return {
  name: 'source-and-services-selection',
  plugins: [plugin(SelectedPlugin, { autoStart: true })],
  services: await servicesPreset(startup),
  coreConfig: { vault: { backend: 'bindings' } },
  prepare: ({ host }) => { globalThis.__selectionHost = host },
 }
})
`,
		)
		await buildApplication(root)
		const inventory = await readWorkbenchFederationDeploymentInventory(join(root, 'dist'))
		const content = await readWorkbenchContentDeploymentInventory(join(root, 'dist/workbench'))
		expect(inventory.producers.map(({ plan }) => plan.definition.exportName)).toEqual([
			'SelectedPlugin',
		])
		expect(inventory.producers[0]!.plan.entries.map(({ descriptor }) => descriptor.key)).toEqual([
			'settings',
		])
		expect(content.entries.map(({ definition }) => definition)).toEqual([
			inventory.producers[0]!.plan.definition,
		])
		const compiled = parseWorkbenchContentSet(
			JSON.parse(
				await readFile(
					join(
						root,
						'dist/workbench',
						content.entries[0]!.artifactRoot,
						WORKBENCH_CONTENT_ARTIFACT_FILE,
					),
					'utf8',
				),
			),
		)
		expect(compiled.entries.map(({ key }) => key)).toEqual(['guide'])
		expect(JSON.stringify(compiled)).toContain('Selected guide')
		const producerDirectories = await readdir(join(root, 'dist/workbench'))
		expect(producerDirectories.filter((name) => name.startsWith('pluxel_workbench_'))).toEqual([
			inventory.producers[0]!.plan.producer,
		])
		const contentFiles = await readdir(join(root, 'dist/workbench/content'), {
			recursive: true,
			withFileTypes: true,
		})
		expect(
			contentFiles.filter(
				(entry) => entry.isFile() && entry.name === WORKBENCH_CONTENT_ARTIFACT_FILE,
			),
		).toHaveLength(1)
		for (const file of ['app.ts', 'owners.ts', 'panel.tsx', 'guide.md']) await rm(join(root, file))
		await assertRuntimeCatalog(root, ['SelectedPlugin'])
	} finally {
		await rm(root, { recursive: true, force: true })
	}
}, 90_000)
