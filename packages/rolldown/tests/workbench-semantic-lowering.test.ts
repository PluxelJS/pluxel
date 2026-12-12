import { execFileSync } from 'node:child_process'
import { readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { workbenchFederationBuildOutDir } from '@pluxel/core/federation'
import { createFixture } from 'fs-fixture'
import { dirname, resolve } from 'pathe'
import { rolldown } from 'rolldown'
import { describe, expect, it } from 'vitest'
import { createSemanticsPlugin } from '../src/compiler/semantics'
import { artifactBuildPlugin } from '../src/artifacts/build-plugin'
import { buildWorkbenchFederationProducer } from '../src/workbench/ui'
import { validateWorkbenchFederationArtifact } from '../src/workbench/artifact'
import { resolveWorkbenchFederationShared } from '../src/workbench/build-contract'
import { createWorkbenchSemanticLowering } from '../src/workbench/semantic-lowering'
import { collectModule, fixtureFiles, owner } from './_helpers/workbench-lowering-fixture'

const testRequire = createRequire(import.meta.url)
const typescriptBin = resolve(dirname(testRequire.resolve('typescript/package.json')), 'bin/tsc')

describe('Workbench semantic lowering', () => {
	it('builds relocated type assets for mixed renderer imports without executing server code', async () => {
		await using fixture = await createFixture(fixtureFiles())
		await writeFile(
			resolve(fixture.path, 'src/settings.tsx'),
			`import { createWorkbenchRenderer } from '@pluxel/workbench/react'
import { type SettingsChange as Change, SemanticWorkbench as Editor, type SettingsApi } from './plugin.ts'
export type EditorChange = Change
const settings = createWorkbenchRenderer(Editor.settings)
export default settings.render(function Settings() {
	const { api, store } = settings.useWorkbench()
	const state: ReturnType<SettingsApi['snapshot']> = api.snapshot()
	const edit: Change = { enabled: state.enabled }
	const current: boolean = store.get().settings.enabled
	// @ts-expect-error the browser projection must retain the exact View state
	const invalidState: string = store.get().settings.enabled
	// @ts-expect-error Change must retain the author's exact property type
	const invalid: Change = { enabled: 'yes' }
	// @ts-expect-error the browser projection must retain the exact View API
	api.select('not-a-settings-method')
	return null
})
`,
			'utf-8',
		)
		await writeFile(
			resolve(fixture.path, 'src/picker.tsx'),
			`import { createWorkbenchRenderer } from '@pluxel/workbench/react'
import { SemanticWorkbench, type SettingsChange } from './plugin.ts'
export type PickerChange = SettingsChange
const picker = createWorkbenchRenderer(SemanticWorkbench.picker)
export default picker.render(function Picker() {
	const { provider, consumer } = picker.useWorkbench()
	provider.select('selected')
	consumer.preview('selected')
	// @ts-expect-error provider and consumer contracts must not collapse to any
	provider.preview('not-a-provider-method')
	return null
})
`,
			'utf-8',
		)
		await writeFile(
			resolve(fixture.path, 'src/protocol.ts'),
			`import type { RpcTarget } from 'capnweb'
export interface SettingsApi extends RpcTarget {
	snapshot(): { enabled: boolean }
}
export interface SettingsState {
	settings: { enabled: boolean }
}
export type PickerApi = RpcTarget & {
	select(id: string): Promise<void>
}
export interface PickerConsumerApi extends RpcTarget {
	preview(id: string): void
}
`,
			'utf-8',
		)
		await writeFile(
			resolve(fixture.path, 'src/protocol-index.ts'),
			`export type { PickerApi, PickerConsumerApi, SettingsApi, SettingsState } from './protocol.ts'\n`,
			'utf-8',
		)
		const code = `
import { defineServiceRef } from '@pluxel/core'

import { workbench } from '@pluxel/workbench'
import type { PickerApi, PickerConsumerApi, SettingsApi, SettingsState } from './protocol-index.ts'
import type { Workbench } from '@pluxel/workbench'
export type { SettingsApi } from './protocol-index.ts'
export interface SettingsChange { enabled: boolean }
if (typeof window !== 'undefined') throw new Error('MIXED_IMPORT_SERVER_CODE_ONLY')
const WorkbenchRef = defineServiceRef<Workbench>()

const renderer = './settings.tsx'
function entries(viewRenderer: string) {
	return {
		settings: workbench.view<SettingsApi, SettingsState>({
			renderer: viewRenderer,
			placement: { kind: 'tab', label: 'Settings' },
		}),
		picker: workbench.attachment<PickerApi, PickerConsumerApi>({
			renderer: './picker.tsx',
		}),
	}
}
export const SemanticWorkbench = workbench.define(import.meta.url, entries(renderer))

class SemanticPlugin {
	declare ctx: { service(ref: ReturnType<typeof defineServiceRef<Workbench>>): Workbench | undefined }
	init() {
		this.ctx.service(WorkbenchRef)?.publish(SemanticWorkbench, {
			settings: () => ({}),
			picker: () => ({}),
		})
	}
}
`
		const lowering = createWorkbenchSemanticLowering(fixture.path)
		await collectModule(lowering, fixture.path, 'src/plugin.ts', code)
		const plans = await lowering.plans()

		expect(plans).toHaveLength(1)
		expect(plans[0]).toMatchObject({
			definition: owner,
			buildRevision: expect.stringMatching(/^[a-f0-9]{24}$/),
			entries: [
				{ descriptor: { kind: 'attachment', owner, key: 'picker' }, expose: './views/picker' },
				{ descriptor: { kind: 'view', owner, key: 'settings' }, expose: './views/settings' },
			],
		})
		const outDir = resolve(fixture.path, 'dist/semantic-producer')
		await buildWorkbenchFederationProducer({
			root: fixture.path,
			plan: plans[0]!,
			outDir,
			minify: false,
			packageMode: 'distribution',
			typeAssets: 'required',
		})
		const artifactEntries = await readdir(outDir, { recursive: true })
		const artifactFiles = artifactEntries.map(String)
		const browserCode = await Promise.all(
			artifactFiles
				.filter((file) => /\.(m?js|map)$/.test(file) && !file.endsWith('.d.ts.map'))
				.map((file) => readFile(resolve(outDir, file), 'utf-8')),
		)
		expect(browserCode.join('\n')).not.toContain('MIXED_IMPORT_SERVER_CODE_ONLY')
		const declarations = await Promise.all(
			artifactFiles
				.filter((file) => file.endsWith('.d.ts'))
				.map((file) => readFile(resolve(outDir, file), 'utf-8')),
		)
		expect(declarations).not.toHaveLength(0)
		expect(declarations.join('\n')).not.toContain(fixture.path)
		expect(declarations.join('\n')).not.toContain('src/plugin.ts')
		const settingsDeclaration = artifactFiles.find((file) =>
			file.endsWith('/settings.definition.d.ts'),
		)
		expect(settingsDeclaration).toBeTypeOf('string')
		const settingsDeclarationPath = resolve(outDir, settingsDeclaration!)
		const rendererDeclaration = artifactFiles.find((file) =>
			file.endsWith('/settings.renderer.d.ts'),
		)
		expect(rendererDeclaration).toBeTypeOf('string')
		const rendererDeclarationPath = resolve(outDir, rendererDeclaration!)
		const rendererTypes = await readFile(rendererDeclarationPath, 'utf-8')
		expect(rendererTypes).toContain('SettingsChange as Change')
		expect(rendererTypes).toContain('EditorChange = Change')
		await rm(resolve(fixture.path, 'src'), { recursive: true, force: true })
		try {
			execFileSync(
				process.execPath,
				[
					typescriptBin,
					'--ignoreConfig',
					'--noEmit',
					'--pretty',
					'false',
					'--module',
					'ESNext',
					'--moduleResolution',
					'Bundler',
					'--target',
					'ES2022',
					'--lib',
					'ES2024,DOM,DOM.Iterable,ESNext.Disposable',
					settingsDeclarationPath,
					rendererDeclarationPath,
				],
				{ cwd: fixture.path, stdio: 'pipe' },
			)
		} catch (error) {
			const output = error as { stdout?: Buffer; stderr?: Buffer }
			throw new Error(
				`packaged Workbench declaration did not resolve:\n${output.stdout?.toString() ?? ''}${output.stderr?.toString() ?? ''}`,
				{ cause: error },
			)
		}
		const compatibility = resolveWorkbenchFederationShared(fixture.path).compatibility
		const validation = await validateWorkbenchFederationArtifact(outDir, {
			plan: plans[0]!,
			compatibility,
		})
		if (validation.valid === false) throw new Error(validation.reason)
		expect(validation.manifest.shared).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					name: '@pluxel/workbench',
					version: '0.1.0',
					requiredVersion: '0.1.0',
					singleton: true,
				}),
				expect.objectContaining({
					name: '@pluxel/workbench/internal/react',
					version: '0.1.0',
					requiredVersion: '0.1.0',
					singleton: true,
				}),
				expect.objectContaining({
					name: '@pluxel/workbench/react',
					version: '0.1.0',
					requiredVersion: '0.1.0',
					singleton: true,
				}),
			]),
		)
	}, 60_000)

	it('projects one exact renderer scope without executing server code and keeps mixed Content schemas and handlers out of browser outputs', async () => {
		const serverSentinel = 'SCOPE_SERVER_DEFINITION_MUST_NOT_EXECUTE_97ac'
		const schemaSentinel = 'SERVER_ONLY_CONTENT_SCHEMA_51d0a1'
		const handlerSentinel = 'SERVER_ONLY_CONTENT_HANDLER_b99c42'
		const files = fixtureFiles()
		files['src/guide.md'] = '::slot[status]\n\n::slot[probe]\n'
		files['src/server-label.ts'] = `
if (typeof window !== 'undefined') throw new Error('${serverSentinel}')
export const serverLabel = 'Settings'
`
		files['src/content-schema.ts'] = `
export const schemaSentinel = '${schemaSentinel}'
export const StatusSchema = { marker: schemaSentinel }
export const ProbeSchema = { marker: schemaSentinel }
`
		files['src/content-handler.ts'] = `
export const handlerSentinel = '${handlerSentinel}'
export function probe() { return handlerSentinel }
`
		files['src/settings.types.ts'] = `
import type { ScopedWorkbench } from './workbench.ts'
export type SettingsDescriptor = typeof ScopedWorkbench.settings
`
		files['src/settings.scope.ts'] = `
import { createWorkbenchRenderer } from '@pluxel/workbench/react'
import type { SettingsDescriptor } from './settings.types.ts'
import { ScopedWorkbench } from './workbench.ts'
export type SettingsScopeDescriptor = SettingsDescriptor
export const settingsRenderer = createWorkbenchRenderer(ScopedWorkbench.settings)
`
		files['src/settings-page.tsx'] = `
import { settingsRenderer } from './settings.scope.ts'
export function SettingsPage() {
	const { api } = settingsRenderer.useWorkbench()
	api.snapshot()
	return 'scope-page-marker'
}
`
		files['src/settings.tsx'] = `
import { SettingsPage } from './settings-page.tsx'
import { settingsRenderer } from './settings.scope.ts'
export default settingsRenderer.render(SettingsPage)
`
		await using fixture = await createFixture(files)
		const code = `
import type { RpcTarget } from 'capnweb'
import { Workbench, workbench } from '@pluxel/workbench'
import { serverLabel } from './server-label.ts'
import { StatusSchema, ProbeSchema } from './content-schema.ts'
import { probe } from './content-handler.ts'
interface SettingsApi extends RpcTarget { snapshot(): { enabled: boolean } }
export const ScopedWorkbench = workbench.define(import.meta.url, {
	guide: workbench.content({
		document: './guide.md',
		slots: {
			status: workbench.data(StatusSchema),
			probe: workbench.action({ label: 'Probe', input: ProbeSchema }),
		},
		placement: { kind: 'tab', label: 'Guide' },
	}),
	settings: workbench.view<SettingsApi>({
		renderer: './settings.tsx',
		placement: { kind: 'tab', label: serverLabel },
	}),
})
class SemanticPlugin {
	declare ctx: { service(definition: typeof Workbench): Workbench }
	init() {
		this.ctx.service(Workbench).publish(ScopedWorkbench, {
			guide: () => ({ load: () => ({ status: {} }), actions: { probe } }),
			settings: () => ({}),
		})
	}
}
`
		const lowering = createWorkbenchSemanticLowering(fixture.path)
		await collectModule(lowering, fixture.path, 'src/workbench.ts', code)
		const [plan] = await lowering.plans()
		const outDir = resolve(fixture.path, 'dist/scoped-producer')
		await buildWorkbenchFederationProducer({
			root: fixture.path,
			plan: plan!,
			outDir,
			minify: false,
			sourcemap: true,
			packageMode: 'development',
			typeAssets: 'optional',
		})

		let foundMarker = false
		const leaked: string[] = []
		for (const name of await readdir(outDir, { recursive: true })) {
			const path = resolve(outDir, name)
			const stats = await stat(path)
			if (!stats.isFile()) continue
			const body = await readFile(path)
			if (
				(name.endsWith('.js') || name.endsWith('.map')) &&
				body.includes(Buffer.from('scope-page-marker'))
			) {
				foundMarker = true
			}
			if (
				body.includes(Buffer.from(serverSentinel)) ||
				body.includes(Buffer.from(schemaSentinel)) ||
				body.includes(Buffer.from(handlerSentinel))
			) {
				leaked.push(name)
			}
		}
		expect(foundMarker).toBe(true)
		expect(leaked).toEqual([])
	}, 60_000)

	it('builds a workspace producer from its package root into the host deployment root', async () => {
		const files = fixtureFiles()
		files['packages/nested/package.json'] = JSON.stringify({
			name: '@example/nested-plugin',
			type: 'module',
			devDependencies: {
				'@pluxel/workbench': '0.1.0',
				react: '19.3.0',
				'react-dom': '19.3.0',
			},
		})
		files['packages/nested/tsconfig.json'] = JSON.stringify({
			extends: '../../tsconfig.json',
			include: ['src', '.pluxel/workbench-generated'],
		})
		files['packages/shared/src/label.ts'] = "export const settingsLabel = 'Workspace settings'\n"
		files['packages/nested/src/settings.tsx'] = `
import { settingsLabel } from '../../shared/src/label.ts'
export default function Settings() { return settingsLabel }
`
		await using fixture = await createFixture(files)
		await symlink(
			resolve(fixture.path, 'node_modules'),
			resolve(fixture.path, 'packages/nested/node_modules'),
			'dir',
		)
		const code = `
import { Workbench, workbench } from '@pluxel/workbench'
export const SemanticWorkbench = workbench.define(import.meta.url, {
	settings: workbench.view({
		renderer: './settings.tsx',
		placement: { kind: 'tab', label: 'Settings' },
	}),
})
class SemanticPlugin {
	declare ctx: { service(definition: typeof Workbench): Workbench }
	init() { this.ctx.service(Workbench).publish(SemanticWorkbench, { settings: () => ({}) }) }
}
`
		const lowering = createWorkbenchSemanticLowering(fixture.path)
		await collectModule(lowering, fixture.path, 'packages/nested/src/plugin.ts', code)
		const [compilation] = await lowering.compilations()
		const nestedRoot = resolve(fixture.path, 'packages/nested')

		expect(compilation?.root).toBe(nestedRoot)
		const bridgeEntryPath = compilation?.plan.entries[0]?.bridgeEntryPath
		expect(bridgeEntryPath).toMatch(/^\.pluxel\/workbench-generated\//)
		const generated = await readFile(resolve(nestedRoot, bridgeEntryPath!), 'utf-8')
		expect(generated).toContain('../../../../src/settings.tsx')
		expect(generated).not.toContain('plugin.ts')

		const artifactPlugin = artifactBuildPlugin({
			root: fixture.path,
			buildDir: 'host-dist',
			workbench: { compilations: async () => [compilation!] },
		})
		const writeBundle = artifactPlugin.writeBundle as (() => Promise<void>) | undefined
		await writeBundle?.call({})

		const deploymentOutDir = resolve(
			fixture.path,
			workbenchFederationBuildOutDir(compilation!.plan, 'host-dist'),
		)
		const validation = await validateWorkbenchFederationArtifact(deploymentOutDir, {
			plan: compilation!.plan,
			compatibility: resolveWorkbenchFederationShared(fixture.path).compatibility,
		})
		expect(validation).toMatchObject({ valid: true })
	}, 60_000)

	it('binds plans to canonical owners discovered by the Plugin semantic pass', async () => {
		const files = fixtureFiles()
		const workbenchPackage = 'node_modules/@pluxel/workbench/package.json'
		const manifest = JSON.parse(files[workbenchPackage]!)
		manifest.exports['.'] = { '@pluxel/source': './index.js', default: './index.js' }
		files[workbenchPackage] = JSON.stringify(manifest)
		files['src/plugin.ts'] = `
import { defineServiceRef, BasePlugin, Plugin } from '@pluxel/core'
import { workbench } from '@pluxel/workbench'
import type { Workbench } from '@pluxel/workbench'
const WorkbenchRef = defineServiceRef<Workbench>()
export const SemanticWorkbench = workbench.define(import.meta.url, {
	settings: workbench.view({
		renderer: './settings.tsx',
		placement: { kind: 'tab' },
	}),
})
@Plugin()
export class SemanticPlugin extends BasePlugin {
	protected override init() {
		const publication = this.ctx.service(WorkbenchRef)?.publish(SemanticWorkbench, { settings: () => ({}) })
		publication?.link('settings')
	}
}
`
		await using fixture = await createFixture(files)
		const collector = createSemanticsPlugin({ root: fixture.path })
		const bundle = await rolldown({
			input: resolve(fixture.path, 'src/plugin.ts'),
			external: ['@pluxel/core', '@pluxel/core/toolchain', '@pluxel/workbench'],
			plugins: [collector.plugin],
		})
		await bundle.generate({ format: 'esm' })
		await bundle.close()

		const plugin = collector.definitions().find((item) => item.className === 'SemanticPlugin')
		const plans = await collector.workbenchPlans()
		expect(plugin?.definition).toEqual({
			entry: { kind: 'source-entry', sourceSpace: 'app', path: 'src/plugin.ts' },
			exportName: 'SemanticPlugin',
		})
		expect(plans).toHaveLength(1)
		expect(plans[0]?.definition).toEqual(plugin?.definition)
	})

	it('builds localized nested producers and keys immutable artifacts by translation inputs', async () => {
		const messageFormat = await readFile(
			testRequire.resolve('@inlang/plugin-message-format'),
			'utf8',
		)
		const settings = JSON.stringify({
			baseLocale: 'en',
			locales: ['en', 'zh-CN'],
			modules: ['./message-format.js'],
			'plugin.inlang.messageFormat': { pathPattern: './strings/{locale}.json' },
		})
		const imports = {
			'#i18n': './.pluxel/i18n/index.js',
			'#i18n/messages': './.pluxel/i18n/messages.js',
		}
		const files = fixtureFiles()
		for (const name of ['nested', 'shared']) {
			const path = `packages/${name}`
			files[`${path}/package.json`] = JSON.stringify({
				name: `@example/${name}`,
				type: 'module',
				imports,
			})
			files[`${path}/project.inlang/settings.json`] = settings
			files[`${path}/message-format.js`] = messageFormat
			files[`${path}/strings/en.json`] = JSON.stringify({
				heading: `${name}-localized-heading`,
				unused: `${name}-unused-translation-sentinel`,
			})
		}
		files['packages/nested/src/settings.tsx'] = `
import { resolveLocale } from '#i18n'
import { m } from '#i18n/messages'
import { settingsLabel } from '../../shared/label.ts'
export default function Settings() { return m.heading({}, { locale: resolveLocale('zh-CN') }) + settingsLabel() }
`
		files['packages/shared/label.ts'] = `
import { heading } from '#i18n/messages'
export function settingsLabel() { return heading() }
`
		await using fixture = await createFixture(files)
		const producerRoot = resolve(fixture.path, 'packages/nested')
		const siblingRoot = resolve(fixture.path, 'packages/shared')
		const lowering = createWorkbenchSemanticLowering(fixture.path)
		await collectModule(
			lowering,
			fixture.path,
			'packages/nested/src/plugin.ts',
			`
import { Workbench, workbench } from '@pluxel/workbench'
export const SemanticWorkbench = workbench.define(import.meta.url, {
	settings: workbench.view({ renderer: './settings.tsx', placement: { kind: 'tab' } }),
})
class SemanticPlugin {
	init() { this.ctx.service(Workbench).publish(SemanticWorkbench, { settings: () => ({}) }) }
}
`,
		)
		const [first] = await lowering.compilations()
		const localizedMessage = resolve(producerRoot, 'strings/zh-CN.json')
		expect(first?.i18n?.map((project) => project.packageRoot).sort()).toEqual([
			producerRoot,
			siblingRoot,
		])
		expect(first?.i18n?.some((project) => project.matchesSource(localizedMessage))).toBe(true)
		expect(first?.sources).toEqual(
			expect.arrayContaining([
				resolve(producerRoot, 'project.inlang/settings.json'),
				resolve(producerRoot, 'strings/en.json'),
				resolve(siblingRoot, 'strings/en.json'),
			]),
		)
		expect(first?.sources.some((source) => source.includes('/.pluxel/i18n/'))).toBe(false)
		expect(first?.sources).not.toContain(localizedMessage)
		await expect(stat(resolve(fixture.path, '.pluxel/i18n/index.d.ts'))).rejects.toMatchObject({
			code: 'ENOENT',
		})

		const build = (compilation: typeof first, outDir?: string) =>
			buildWorkbenchFederationProducer({
				root: producerRoot,
				applicationRoot: fixture.path,
				packageMode: 'development',
				minify: false,
				plan: compilation!.plan,
				i18n: compilation!.i18n,
				outDir,
			})
		const chunks = async (outDir: string) => {
			const entries = await readdir(outDir, { recursive: true })
			const javascript = await Promise.all(
				entries
					.filter((file) => file.endsWith('.js'))
					.map((file) => readFile(resolve(outDir, file), 'utf8')),
			)
			return javascript.join('\n')
		}
		const initialBuild = await build(first)
		const initialCode = await chunks(initialBuild.outDir)
		expect(initialCode).toContain('nested-localized-heading')
		expect(initialCode).toContain('shared-localized-heading')
		expect(initialCode).not.toMatch(/unused-translation-sentinel|node:async_hooks/)
		const stamp = resolve(initialBuild.outDir, 'pluxel-producer.json')
		const initialStamp = await stat(stamp)
		lowering.invalidate()
		const [unchanged] = await lowering.compilations()
		expect(unchanged?.plan.buildRevision).toBe(first?.plan.buildRevision)
		expect(await build(unchanged)).toEqual(initialBuild)
		const reusedStamp = await stat(stamp)
		expect(reusedStamp.mtimeMs).toBe(initialStamp.mtimeMs)

		await writeFile(localizedMessage, JSON.stringify({ heading: 'new-localized-heading' }))
		lowering.invalidate()
		const [changed] = await lowering.compilations()
		expect(changed?.plan.buildRevision).not.toBe(first?.plan.buildRevision)
		expect(changed?.sources).toContain(localizedMessage)
		await expect(build(first, resolve(fixture.path, 'stale-output'))).rejects.toThrow(
			/translation inputs changed/,
		)
		const updatedBuild = await build(changed)
		expect(await chunks(updatedBuild.outDir)).toContain('new-localized-heading')

		await rm(localizedMessage)
		lowering.invalidate()
		const [removed] = await lowering.compilations()
		expect(removed?.plan.buildRevision).toBe(first?.plan.buildRevision)

		await rm(resolve(producerRoot, 'project.inlang'), { recursive: true })
		lowering.invalidate()
		await expect(lowering.compilations()).rejects.toThrow(/Missing .*project.inlang\/settings.json/)
	}, 60_000)
})
