import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
	findPluginSources,
	inspectPlugin,
	listPlugins,
	inspectFile,
	inspectProject,
	type InspectionSection,
} from '@pluxel/agent-sdk'

const roots: string[] = []
const mailReference = 'package:@fixture/mail::MailPlugin'
function available<T>(section: InspectionSection<T>): T {
	expect(section.status).not.toBe('unavailable')
	if (section.status === 'unavailable') throw new Error(section.reason.message)
	return section.value
}

async function fixture() {
	const root = await mkdtemp(join(tmpdir(), 'pluxel-inspection-project-'))
	roots.push(root)
	const packageRoot = join(root, 'plugins/mail')
	await mkdir(join(packageRoot, 'src'), { recursive: true })
	await writeFile(join(root, 'package.json'), JSON.stringify({ private: true }))
	await writeFile(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - plugins/*\n')
	await writeFile(
		join(packageRoot, 'package.json'),
		JSON.stringify({
			name: '@fixture/mail',
			type: 'module',
			exports: { '.': { '@pluxel/source': './src/index.ts', default: './dist/index.js' } },
			scripts: { test: 'vitest run', typecheck: 'tsc --noEmit' },
		}),
	)
	await writeFile(
		join(packageRoot, 'src/schema.ts'),
		`
import * as v from 'valibot'
export const SharedSchema = v.object({ retries: v.optional(v.number(), 3) })
throw new Error('SCHEMA_MUST_NOT_EXECUTE')
`,
	)
	await writeFile(
		join(packageRoot, 'src/shared.ts'),
		`
import { definePluginRef, PluginPart } from '@pluxel/core'
import type { Chat } from '@fixture/chat'
import { SharedSchema } from './schema'
const ChatRef = definePluginRef<Chat>()
export class SharedPart extends PluginPart {
  declare static readonly $spec: typeof SharedSchema
  init(init) { init.attachTo(ChatRef, () => {}) }
  readonly config = this.$use.config(SharedSchema)
}
`,
	)
	await writeFile(
		join(packageRoot, 'src/index.ts'),
		`
import { BasePlugin, Plugin } from '@pluxel/core'
import { SharedPart } from './shared'
@Plugin() export class MailPlugin extends BasePlugin {
  declare static readonly $spec: { readonly parts: { readonly primary: typeof SharedPart; readonly backup: typeof SharedPart } }
  readonly primary = this.$use.part(SharedPart)
  readonly backup = this.$use.part(SharedPart)
}
@Plugin() export class OtherPlugin extends BasePlugin {
  declare static readonly $spec: { readonly parts: { readonly shared: typeof SharedPart } }
  readonly shared = this.$use.part(SharedPart)
}
throw new Error('PLUGIN_MUST_NOT_EXECUTE')
`,
	)
	return { root, packageRoot }
}

afterEach(async () => {
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe('project inspection public API', () => {
	it('finds all published declarations in overlapping package and directory targets, including aliases and abstract tokens', async () => {
		const { root, packageRoot } = await fixture()
		const source = join(packageRoot, 'src')
		await mkdir(join(source, 'backends'))
		await writeFile(join(source, 'index.ts'), "export * from './backends/providers'")
		const providers = join(source, 'backends/providers.ts')
		await writeFile(
			providers,
			[
				"import { BasePlugin, Plugin } from '@pluxel/core'",
				'export abstract class Backend extends BasePlugin {}',
				'@Plugin() class InternalName extends BasePlugin {}',
				'export { InternalName as PublicProvider }',
				...Array.from(
					{ length: 51 },
					(_, i) => `@Plugin() export class Extra${i} extends BasePlugin {}`,
				),
				"throw new Error('SOURCE_MUST_NOT_EXECUTE')",
			].join('\n'),
		)
		await mkdir(join(packageRoot, 'tests'))
		await writeFile(
			join(packageRoot, 'tests/private.ts'),
			"import { Plugin, BasePlugin } from '@pluxel/core'; @Plugin() class TestOnly extends BasePlugin {}",
		)
		const targets = ['@fixture/mail', './plugins/mail/src/backends', './plugins']
		const pending = findPluginSources(targets, { root })
		targets.fill('@fixture/missing')
		const plugins = await pending
		expect(plugins).toHaveLength(53)
		const backend = plugins[0]!
		expect(backend).toMatchObject({ kind: 'abstract', exportName: 'Backend', nodeAddress: null })
		const provider = plugins.at(-1)!
		expect(provider).toMatchObject({
			kind: 'plugin',
			className: 'InternalName',
			reference: 'package:@fixture/mail::PublicProvider',
			declaration: { file: providers, start: { line: 3 } },
			nodeAddress: { variant: 'default', definition: provider.definition },
		})
		const resolved = await inspectPlugin(provider.definition, { root })
		expect(resolved.data.summary).toEqual(provider)
		expect(await findPluginSources(['./plugins/mail/tests'], { root })).toEqual([])
		expect(await findPluginSources(['./plugins/mail/src/backends'], { root })).toEqual(plugins)
		// A previously discovered declaration can move while its canonical package name stays the same.
		await writeFile(
			join(source, 'index.ts'),
			`import { Plugin, BasePlugin } from '@pluxel/core'; @Plugin() export class PublicProvider extends BasePlugin {}`,
		)
		await expect(inspectPlugin(provider, { root })).rejects.toMatchObject({
			code: 'source_changed',
		})
		await expect(findPluginSources(['./missing'], { root })).rejects.toMatchObject({
			code: 'invalid_input',
		})
		await expect(
			findPluginSources(['./plugins/mail/src/index.ts'], { root }),
		).rejects.toMatchObject({
			code: 'invalid_input',
		})
		await expect(findPluginSources(['@fixture/missing'], { root })).rejects.toMatchObject({
			code: 'package_not_found',
		})
		await writeFile(
			join(packageRoot, 'package.json'),
			JSON.stringify({ name: '@fixture/mail', exports: { '.': './dist/index.js' } }),
		)
		await expect(findPluginSources(['@fixture/mail'], { root })).rejects.toMatchObject({
			code: 'analysis_unavailable',
			context: { file: join(packageRoot, 'package.json') },
		})
	})

	it('discovers multiple named packages in one paged query and preserves an explicit empty selection', async () => {
		const { root } = await fixture()
		const directory = join(root, 'plugins', 'alerts')
		await mkdir(directory)
		await writeFile(
			join(directory, 'package.json'),
			JSON.stringify({
				name: '@fixture/alerts',
				exports: { '.': { '@pluxel/source': './index.ts', default: './dist/index.js' } },
			}),
		)
		await writeFile(
			join(directory, 'index.ts'),
			`
import { BasePlugin, Plugin } from '@pluxel/core'
@Plugin() export class AlertPlugin extends BasePlugin {}
`,
		)
		const packages = ['@fixture/mail', '@fixture/alerts']
		const firstPage = await listPlugins({ root, packages, limit: 2 })
		const first = available(firstPage.data)
		expect(first.items.map((item) => item.reference)).toEqual([
			'package:@fixture/alerts::AlertPlugin',
			mailReference,
		])
		expect(first.nextCursor).toBeTypeOf('string')
		const lastPage = await listPlugins({
			root,
			packages: [...packages.toReversed(), packages[0]!],
			limit: 2,
			cursor: first.nextCursor!,
		})
		const rest = available(lastPage.data)
		expect(rest.items.map((item) => item.reference)).toEqual(['package:@fixture/mail::OtherPlugin'])
		expect(rest.nextCursor).toBeNull()
		const empty = await listPlugins({ root, packages: [] })
		expect(available(empty.data).items).toEqual([])
		await expect(listPlugins({ root, packages: ['../alerts'] })).rejects.toMatchObject({
			code: 'invalid_input',
		})
	})

	it('lists package Plugins and locates repeated Part config without executing project code', async () => {
		const { root, packageRoot } = await fixture()
		const context = { root }
		const listResult = await listPlugins({ ...context, packages: ['@fixture/mail'] })
		const list = available(listResult.data)
		expect(list.items.map((item) => item.exportName).sort()).toEqual(['MailPlugin', 'OtherPlugin'])
		expect(list.nextCursor).toBeNull()
		const result = await inspectPlugin(mailReference, {
			...context,
			include: ['parts', 'config', 'checks'],
		})
		expect(result.data.summary.reference).toBe(mailReference)
		expect(result.data.summary.declaration.file).toBe(join(packageRoot, 'src/index.ts'))
		expect(Object.keys(result.data.sections).sort()).toEqual(['checks', 'config', 'parts'])
		const parts = available(result.data.sections.parts).occurrences
		expect(parts.map((part) => part.partPath).sort()).toEqual([['backup'], ['primary']])
		const configs = available(result.data.sections.config).declarations
		expect(configs.map((config) => config.configPath).sort()).toEqual([['backup'], ['primary']])
		for (const config of configs) {
			expect(config.schema.declaration?.file).toBe(join(packageRoot, 'src/schema.ts'))
			expect(config.schema.symbol).toBe('SharedSchema')
			expect(config.declaration.start.line).toBeGreaterThan(0)
		}
		expect(
			available(result.data.sections.checks)
				.scripts.map((script) => script.name)
				.sort(),
		).toEqual(['test', 'typecheck'])
		const summary = await inspectPlugin(mailReference, context)
		expect(summary.data.sections).toEqual({})
	})

	it('filters by occurrence while retaining canonical Plugin ownership', async () => {
		const { root } = await fixture()
		const context = { root }
		const result = await inspectPlugin(mailReference, {
			...context,
			partPath: ['backup'],
			include: ['parts', 'config', 'dependencies'],
		})
		const dependencies = available(result.data.sections.dependencies)
		expect(dependencies.optional).toEqual([])
		expect(dependencies.attachments.map((target) => target.exportName)).toEqual(['Chat'])
		expect(dependencies.origins).toMatchObject([
			{
				partPath: ['backup'],
				attachments: [
					{
						definition: { exportName: 'Chat' },
						declaration: { file: join(root, 'plugins/mail/src/shared.ts') },
					},
				],
			},
		])
		expect(result.data.summary.reference).toBe(mailReference)
		expect(available(result.data.sections.parts).occurrences.map((part) => part.partPath)).toEqual([
			['backup'],
		])
		expect(
			available(result.data.sections.config).declarations.map((config) => config.configPath),
		).toEqual([['backup']])
		await expect(
			inspectPlugin(mailReference, { ...context, partPath: ['missing'] }),
		).rejects.toMatchObject({
			code: 'part_not_found',
		})
	})

	it('finds all public owners of a shared schema and Part', async () => {
		const { root } = await fixture()
		const context = { root }
		const schemaResult = await inspectFile('plugins/mail/src/schema.ts', context)
		const schema = available(schemaResult.data)
		expect(schema.scope).toBe('workspace-plugin-declarations')
		expect(schema.items.map((item) => item.definition.exportName).sort()).toEqual([
			'MailPlugin',
			'OtherPlugin',
		])
		const mail = schema.items.find((item) => item.reference === mailReference)!
		expect(mail.relations.map((relation) => relation.kind)).toEqual([
			'config-schema',
			'config-schema',
		])
		expect(mail.relations.map((relation) => relation.partPath).sort()).toEqual([
			['backup'],
			['primary'],
		])
		const partResult = await inspectFile('plugins/mail/src/shared.ts', context)
		const part = available(partResult.data)
		expect(part.items.map((item) => item.definition.exportName).sort()).toEqual([
			'MailPlugin',
			'OtherPlugin',
		])
		expect(
			part.items.every((item) => item.relations.some((relation) => relation.kind === 'part')),
		).toBe(true)
	})

	it('rereads changed schemas and rejects pagination over changed inputs', async () => {
		const { root, packageRoot } = await fixture()
		const context = { root }
		const before = await inspectPlugin(mailReference, { ...context, include: ['config'] })
		const firstResult = await listPlugins({ ...context, packages: ['@fixture/mail'], limit: 1 })
		const first = available(firstResult.data)
		expect(first.nextCursor).not.toBeNull()
		const nextResult = await listPlugins({
			...context,
			packages: ['@fixture/mail'],
			limit: 1,
			cursor: first.nextCursor!,
		})
		const next = available(nextResult.data)
		expect(next.items[0]!.reference).not.toBe(first.items[0]!.reference)
		await writeFile(join(packageRoot, 'src/schema.ts'), `\n\nexport const SharedSchema = {}\n`)
		const after = await inspectPlugin(mailReference, { ...context, include: ['config'] })
		expect(after.revision).not.toBe(before.revision)
		expect(
			available(after.data.sections.config).declarations[0]!.schema.declaration?.start.line,
		).toBe(3)
		await writeFile(
			join(packageRoot, 'src/index.ts'),
			`import { BasePlugin, Plugin } from '@pluxel/core'\n@Plugin() export class RenamedPlugin extends BasePlugin {}`,
		)
		await expect(
			listPlugins({
				...context,
				packages: ['@fixture/mail'],
				limit: 1,
				cursor: first.nextCursor!,
			}),
		).rejects.toMatchObject({ code: 'cursor_stale' })
		const renamed = await listPlugins({ ...context, packages: ['@fixture/mail'] })
		expect(available(renamed.data).items.map((item) => item.exportName)).toEqual(['RenamedPlugin'])
		expect(before.data.summary.exportName).toBe('MailPlugin')
	})

	it('has stable failure codes for cancellation and invalid inputs', async () => {
		const { root } = await fixture()
		await expect(inspectProject({ root, signal: AbortSignal.abort() })).rejects.toMatchObject({
			code: 'aborted',
		})
		const context = { root }
		await expect(listPlugins({ ...context, limit: 0 })).rejects.toMatchObject({
			code: 'invalid_input',
		})
		await expect(inspectPlugin('not-a-plugin', context)).rejects.toMatchObject({
			code: 'invalid_input',
		})
		await expect(
			inspectPlugin('package:@fixture/mail::MissingPlugin', context),
		).rejects.toMatchObject({
			code: 'plugin_not_found',
		})
	})

	it('captures query inputs before file IO so later caller edits cannot alter validation or scope', async () => {
		const { root } = await fixture()
		const context = { root }
		const options = { packages: ['@fixture/mail'], limit: 1 }
		const pending = listPlugins({ ...context, ...options })
		options.packages[0] = '@fixture/missing'
		options.limit = 201
		const result = await pending
		expect(available(result.data).items).toHaveLength(1)

		const include: ('config' | 'parts')[] = ['config']
		const partPath = ['backup']
		const pendingPlugin = inspectPlugin(mailReference, { ...context, include, partPath })
		include[0] = 'parts'
		partPath[0] = 'missing'
		const plugin = await pendingPlugin
		expect(Object.keys(plugin.data.sections)).toEqual(['config'])
		const config = plugin.data.sections.config
		if (!config) throw new Error('Expected the config section selected at admission')
		expect(available(config).declarations[0]!.partPath).toEqual(['backup'])
	})

	it('rejects sparse section and Part path arrays as invalid query inputs', async () => {
		const { root } = await fixture()
		const context = { root }
		await expect(
			inspectPlugin(mailReference, { ...context, partPath: Array<string>(1) }),
		).rejects.toMatchObject({ code: 'invalid_input' })
		await expect(
			inspectPlugin(mailReference, { ...context, include: Array<'config'>(1) }),
		).rejects.toMatchObject({ code: 'invalid_input' })
	})
})
