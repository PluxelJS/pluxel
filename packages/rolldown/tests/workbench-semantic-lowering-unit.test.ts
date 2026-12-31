import { readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { parsePluginDefinitionAddress, pluginDefinitionIndexKey } from '@pluxel/core'
import { createFixture } from 'fs-fixture'
import { dirname, resolve } from 'pathe'
import { describe, expect, it, vi } from 'vitest'
import * as compilerAst from '../src/compiler/ast'
import * as resolver from '../src/resolver/oxc'
import { parseStandaloneWithLang } from '../src/compiler/ast'
import {
	createWorkbenchSemanticLowering,
	hashWorkbenchRuntimeGraph,
} from '../src/workbench/semantic-lowering'
import {
	publishWorkbenchContentArtifact,
	writeWorkbenchContentDeploymentInventory,
} from '../src/workbench/content-artifact'
import { collectModule, fixtureFiles, owner } from './_helpers/workbench-lowering-fixture'

describe('Workbench semantic lowering (unit)', () => {
	it('projects a resolved panel placement while leaving Content independent of the producer', async () => {
		const files = fixtureFiles()
		files['src/guide.md'] = '# Plugin panel guide\n'
		files['src/settings.tsx'] = `
import { createWorkbenchRenderer } from '@pluxel/workbench/react'
import { SemanticWorkbench } from './plugin.ts'
const renderer = createWorkbenchRenderer(SemanticWorkbench.settings)
export default renderer.render(function Settings() { return null })
`
		files['src/provider.ts'] = `
import { workbench } from '@pluxel/workbench'
export const ProviderWorkbench = workbench.define({ owner: OwnerRef, moduleUrl: import.meta.url, entries: {
	picker: workbench.attachment({ renderer: './picker.tsx' }),
} })
`
		await using fixture = await createFixture(files)
		const code = `
import { Workbench, workbench } from '@pluxel/workbench'
import { ProviderWorkbench } from './provider.ts'
const region = 'bottom'
const options = { label: 'Plugin status', icon: 'settings', order: -12 }
function placement(region, options) { return { kind: 'panel', region, ...options } }
export const SemanticWorkbench = workbench.define({ owner: OwnerRef, moduleUrl: import.meta.url, entries: {
	settings: workbench.view({ renderer: './settings.tsx', placement: placement(region, options) }),
	guide: workbench.content({ document: './guide.md', placement: { kind: 'panel', region: 'left', label: 'Guide' } }),
	fonts: ProviderWorkbench.picker.place({ kind: 'panel', region: 'bottom', label: 'Fonts' }),
} })
class SemanticPlugin {
	init() { this.ctx.service(Workbench).publish(SemanticWorkbench, { settings: () => ({}), fonts: { provider: this.provider } }) }
}
`
		const lowering = createWorkbenchSemanticLowering(fixture.path)
		await collectModule(lowering, fixture.path, 'src/plugin.ts', code)
		const plans = await lowering.plans()
		expect(plans).toHaveLength(1)
		expect(plans[0]!.entries.map((entry) => entry.descriptor.key)).toEqual(['settings'])
		const generatedDir = dirname(resolve(fixture.path, plans[0]!.entries[0]!.bridgeEntryPath))
		const projection = await readFile(resolve(generatedDir, 'settings.definition.ts'), 'utf-8')
		expect(projection).toContain(
			JSON.stringify({
				kind: 'panel',
				region: 'bottom',
				label: 'Plugin status',
				icon: 'settings',
				order: -12,
			}),
		)
		expect(await lowering.contentCompilations()).toHaveLength(1)
	})

	it.each([
		["{ kind: 'panel', region: 'center', label: 'Tool' }", 'region must be left, right, or bottom'],
		["{ kind: 'panel', region: 'left', label: '' }", 'label'],
		[
			"{ kind: 'panel', region: 'right', label: 'Tool', icon: 'arbitrary-icon' }",
			'Unknown Tabler outline icon "arbitrary-icon"',
		],
		[
			"{ kind: 'panel', region: 'right', label: 'Tool', icon: 'settings-filled' }",
			'filled variant',
		],
		[
			"{ kind: 'panel', region: 'right', label: 'Tool', icon: '2fa' }",
			'Tabler alias for "auth-2fa"',
		],
		["{ kind: 'panel', region: 'bottom', label: 'Tool', scope: 'global' }", 'unsupported option'],
	])('rejects invalid static panel declaration %s', async (placement, error) => {
		await using fixture = await createFixture({
			'package.json': JSON.stringify({ name: '@example/panel-validation', type: 'module' }),
			'src/guide.md': '# Guide\n',
		})
		const code = `
import { Workbench, workbench } from '@pluxel/workbench'
export const SemanticWorkbench = workbench.define({ owner: OwnerRef, moduleUrl: import.meta.url, entries: {
	guide: workbench.content({ document: './guide.md', placement: ${placement} }),
} })
class SemanticPlugin { init() { this.ctx.service(Workbench).publish(SemanticWorkbench) } }
`
		const lowering = createWorkbenchSemanticLowering(fixture.path)
		await collectModule(lowering, fixture.path, 'src/plugin.ts', code)
		await expect(lowering.contentCompilations()).rejects.toThrow(error)
	})

	it('compiles Markdown-only Content without creating or resolving an MF producer', async () => {
		await using fixture = await createFixture({
			'package.json': JSON.stringify({ name: '@example/content-only', type: 'module' }),
			'src/guide.md': [
				'# Operations',
				'',
				'See [Operations](#Operations), [运维说明](#运维说明), and [support](mailto:ops@example.com).',
				'',
				'## 运维说明',
				'',
				'| State | Ready |',
				'| :-- | --: |',
				'| Cache | Yes |',
				'',
				'```sh',
				'pluxel status',
				'```',
			].join('\n'),
		})
		const code = `
import { Workbench, workbench } from '@pluxel/workbench'
export const SemanticWorkbench = workbench.define({ owner: OwnerRef, moduleUrl: import.meta.url, entries: {
	guide: workbench.content({
		document: './guide.md',
		placement: { kind: 'tab', label: 'Guide' },
	}),
} })
class SemanticPlugin {
	init() { this.ctx.service(Workbench).publish(SemanticWorkbench) }
}
`
		const lowering = createWorkbenchSemanticLowering(fixture.path)
		await collectModule(lowering, fixture.path, 'src/plugin.ts', code)

		await expect(lowering.plans()).resolves.toEqual([])
		const content = await lowering.contentCompilations()
		expect(content).toHaveLength(1)
		expect(content[0]).toMatchObject({
			digest: expect.stringMatching(/^[a-f\d]{64}$/),
			root: fixture.path,
			contentSet: {
				version: 1,
				kind: 'workbench-content-set',
				definition: owner,
				entries: [{ key: 'guide', content: { version: 1, kind: 'workbench-content', slots: [] } }],
			},
		})
		const blocks = content[0]!.contentSet.entries[0]!.content.document.blocks
		expect(blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ type: 'heading', anchor: 'operations' }),
				expect.objectContaining({ type: 'table' }),
				expect.objectContaining({ type: 'code', language: 'sh', value: 'pluxel status' }),
			]),
		)
		expect(blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ type: 'heading', anchor: 'section' }),
				expect.objectContaining({
					type: 'paragraph',
					children: expect.arrayContaining([
						expect.objectContaining({ target: { kind: 'fragment', anchor: 'operations' } }),
						expect.objectContaining({ target: { kind: 'fragment', anchor: 'section' } }),
					]),
				}),
			]),
		)
		const initialDigest = content[0]!.digest
		await writeFile(resolve(fixture.path, 'src/guide.md'), '# Updated operations\n')
		lowering.invalidate()
		const [updatedContent] = await lowering.contentCompilations()
		expect(updatedContent?.digest).not.toBe(initialDigest)
		await expect(
			readFile(resolve(fixture.path, '.pluxel/workbench-generated/missing'), 'utf-8'),
		).rejects.toMatchObject({ code: 'ENOENT' })
	})

	it('resolves contributed document paths from the final definition and slots from their declaring module', async () => {
		await using fixture = await createFixture({
			'package.json': JSON.stringify({ name: '@example/composed-content', type: 'module' }),
			'src/guide.md': '# Diagnostics\n\n::slot[status]\n',
			'src/shared/entries.ts': `
import { workbench } from '@pluxel/workbench'
const Status = {}
const options = { document: './guide.md', slots: { status: workbench.data(Status) }, placement: { kind: 'tab' } }
export const guide = workbench.content(options)
`,
		})
		const lowering = createWorkbenchSemanticLowering(fixture.path)
		await collectModule(
			lowering,
			fixture.path,
			'src/plugin.ts',
			`
import { Workbench, workbench } from '@pluxel/workbench'
import { guide } from './shared/entries.ts'
export const Pages = workbench.define({ owner: OwnerRef, moduleUrl: import.meta.url, entries: { guide } })
class SemanticPlugin {
	init() { this.ctx.service(Workbench).publish(Pages, { guide: () => ({}) }) }
}
`,
		)
		const [compilation] = await lowering.contentCompilations()
		expect(compilation!.contentSet.entries[0]!.content.slots).toMatchObject([
			{ key: 'status', kind: 'data' },
		])
	})

	it('rejects unsafe or unsupported Markdown at the build boundary', async () => {
		await using fixture = await createFixture({
			'package.json': JSON.stringify({ name: '@example/content-invalid', type: 'module' }),
			'src/guide.md': '# Guide\n\n<script>alert(1)</script>\n',
		})
		const code = `
import { Workbench, workbench } from '@pluxel/workbench'
export const SemanticWorkbench = workbench.define({ owner: OwnerRef, moduleUrl: import.meta.url, entries: {
	guide: workbench.content({
		document: './guide.md',
		placement: { kind: 'route', path: '/guide', title: 'Guide' },
	}),
} })
class SemanticPlugin {
	init() { this.ctx.service(Workbench).publish(SemanticWorkbench) }
}
`
		const lowering = createWorkbenchSemanticLowering(fixture.path)
		await collectModule(lowering, fixture.path, 'src/plugin.ts', code)
		await expect(lowering.contentCompilations()).rejects.toThrow('raw HTML and MDX')
	})

	it('lowers data and action slots without evaluating or serializing their schema bindings', async () => {
		const schemaSentinel = 'CONTENT_SCHEMA_MUST_STAY_SERVER_ONLY_7f31'
		await using fixture = await createFixture({
			'package.json': JSON.stringify({ name: '@example/interactive-content', type: 'module' }),
			'src/guide.md': [
				'# Service',
				'',
				'Endpoint: :slot[status]',
				'',
				'::slot[probe]',
				'',
				'::slot[dialog]',
				'',
				'::slot[clear]',
			].join('\n'),
		})
		const code = `
import { Workbench, workbench } from '@pluxel/workbench'
const StatusSchema = { marker: '${schemaSentinel}' }
const ProbeSchema = { marker: '${schemaSentinel}' }
const slots = {
	status: workbench.data(StatusSchema),
	probe: workbench.action({ label: 'Probe', input: ProbeSchema, form: 'embedded' }),
	dialog: workbench.action({ label: 'Dialog', input: ProbeSchema }),
	clear: workbench.action({ label: 'Clear', confirm: 'Deletes cached state' }),
}
export const SemanticWorkbench = workbench.define({ owner: OwnerRef, moduleUrl: import.meta.url, entries: {
	guide: workbench.content({
		document: './guide.md', slots,
		placement: { kind: 'tab', label: 'Guide' },
	}),
} })
class SemanticPlugin {
	init() { this.ctx.service(Workbench).publish(SemanticWorkbench, { guide: () => ({}) }) }
}
`
		const lowering = createWorkbenchSemanticLowering(fixture.path)
		await collectModule(lowering, fixture.path, 'src/plugin.ts', code)

		await expect(lowering.plans()).resolves.toEqual([])
		const [compilation] = await lowering.contentCompilations()
		const content = compilation!.contentSet.entries[0]!.content
		expect(content.slots).toEqual([
			{
				kind: 'action',
				key: 'clear',
				display: 'block',
				label: 'Clear',
				input: 'none',
				confirm: 'Deletes cached state',
			},
			{
				kind: 'action',
				key: 'dialog',
				display: 'block',
				label: 'Dialog',
				input: 'dialog',
			},
			{
				kind: 'action',
				key: 'probe',
				display: 'block',
				label: 'Probe',
				input: 'embedded',
			},
			{ kind: 'data', key: 'status', display: 'inline' },
		])
		expect(content.document.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ type: 'slot', key: 'probe' }),
				expect.objectContaining({ type: 'slot', key: 'dialog' }),
				expect.objectContaining({ type: 'slot', key: 'clear' }),
				expect.objectContaining({
					type: 'paragraph',
					children: expect.arrayContaining([
						expect.objectContaining({ type: 'slot', key: 'status' }),
					]),
				}),
			]),
		)
		expect(new TextDecoder().decode(compilation!.bytes)).not.toContain(schemaSentinel)
	})

	it.each([
		{
			name: 'unknown slots',
			markdown: '::slot[other]\n',
			slot: 'workbench.data(StatusSchema)',
			error: 'slot other is undeclared',
		},
		{
			name: 'missing slots',
			markdown: '# Guide\n',
			slot: 'workbench.data(StatusSchema)',
			error: 'slot status must appear exactly once',
		},
		{
			name: 'duplicate slots',
			markdown: '::slot[status]\n\n::slot[status]\n',
			slot: 'workbench.data(StatusSchema)',
			error: 'slot status must appear exactly once',
		},
		{
			name: 'inline actions',
			markdown: 'Run :slot[status]\n',
			slot: "workbench.action({ label: 'Run' })",
			error: 'action slot status must be block-level',
		},
		{
			name: 'nested slots',
			markdown: '> :slot[status]\n',
			slot: 'workbench.data(StatusSchema)',
			error: 'slots cannot be nested',
		},
		{
			name: 'slot attributes',
			markdown: '::slot[status]{unexpected=yes}\n',
			slot: 'workbench.data(StatusSchema)',
			error: 'slots do not accept attributes',
		},
		{
			name: 'other directives',
			markdown: '::other[status]\n',
			slot: 'workbench.data(StatusSchema)',
			error: 'directive other is not supported',
		},
	])('rejects $name at the Markdown boundary', async ({ markdown, slot, error }) => {
		await using fixture = await createFixture({
			'package.json': JSON.stringify({ name: '@example/invalid-content-slot', type: 'module' }),
			'src/guide.md': markdown,
		})
		const code = `
import { Workbench, workbench } from '@pluxel/workbench'
const StatusSchema = {}
export const SemanticWorkbench = workbench.define({ owner: OwnerRef, moduleUrl: import.meta.url, entries: {
	guide: workbench.content({
		document: './guide.md', slots: { status: ${slot} },
		placement: { kind: 'tab', label: 'Guide' },
	}),
} })
class SemanticPlugin {
	init() { this.ctx.service(Workbench).publish(SemanticWorkbench, { guide: () => ({}) }) }
}
`
		const lowering = createWorkbenchSemanticLowering(fixture.path)
		await collectModule(lowering, fixture.path, 'src/plugin.ts', code)
		await expect(lowering.contentCompilations()).rejects.toThrow(error)
	})

	it('rejects non-binding schemas and non-exact slot records during semantic lowering', async () => {
		await using fixture = await createFixture({
			'package.json': JSON.stringify({ name: '@example/dynamic-content-slot', type: 'module' }),
			'src/guide.md': '::slot[status]\n',
		})
		const compile = async (slots: string) => {
			const code = `
import { Workbench, workbench } from '@pluxel/workbench'
const StatusSchema = {}
const inherited = { inherited: workbench.data(StatusSchema) }
export const SemanticWorkbench = workbench.define({ owner: OwnerRef, moduleUrl: import.meta.url, entries: {
	guide: workbench.content({
		document: './guide.md', slots: ${slots},
		placement: { kind: 'tab', label: 'Guide' },
	}),
} })
class SemanticPlugin {
	init() { this.ctx.service(Workbench).publish(SemanticWorkbench, { guide: () => ({}) }) }
}
`
			const lowering = createWorkbenchSemanticLowering(fixture.path)
			await collectModule(lowering, fixture.path, 'src/plugin.ts', code)
			return lowering.contentCompilations()
		}
		await expect(compile('{ status: workbench.data(makeSchema()) }')).rejects.toThrow(
			'schema must be a module-level binding',
		)
		await expect(compile('{ ...inherited, status: workbench.data(StatusSchema) }')).rejects.toThrow(
			'slot map requires exact static properties',
		)
		await expect(compile('undefined')).rejects.toThrow(
			'slot map binding undefined is not traceable',
		)
		await expect(
			compile('{ status: workbench.data(StatusSchema), status: workbench.data(StatusSchema) }'),
		).rejects.toThrow('slot map property status is duplicated')
	})

	it('rejects leading frontmatter before CommonMark can reinterpret it as content', async () => {
		await using fixture = await createFixture({
			'package.json': JSON.stringify({ name: '@example/content-frontmatter', type: 'module' }),
			'src/guide.md': '---\ntitle: Guide\n---\n\n# Guide\n',
		})
		const code = `
import { Workbench, workbench } from '@pluxel/workbench'
export const SemanticWorkbench = workbench.define({ owner: OwnerRef, moduleUrl: import.meta.url, entries: {
	guide: workbench.content({
		document: './guide.md',
		placement: { kind: 'tab', label: 'Guide' },
	}),
} })
class SemanticPlugin {
	init() { this.ctx.service(Workbench).publish(SemanticWorkbench) }
}
`
		const lowering = createWorkbenchSemanticLowering(fixture.path)
		await collectModule(lowering, fixture.path, 'src/plugin.ts', code)
		await expect(lowering.contentCompilations()).rejects.toThrow(
			'1:1: frontmatter is not supported',
		)
	})

	it('reuses an exact packaged Content artifact when distribution source has no Markdown', async () => {
		await using fixture = await createFixture({
			'package.json': JSON.stringify({ name: '@example/packaged-content', type: 'module' }),
			'src/guide.md': '# Packaged guide\n',
		})
		const code = `
import { Workbench, workbench } from '@pluxel/workbench'
export const SemanticWorkbench = workbench.define({ owner: OwnerRef, moduleUrl: import.meta.url, entries: {
	guide: workbench.content({
		document: './guide.md',
		placement: { kind: 'tab', label: 'Guide' },
	}),
} })
class SemanticPlugin {
	init() { this.ctx.service(Workbench).publish(SemanticWorkbench) }
}
`
		const source = createWorkbenchSemanticLowering(fixture.path)
		await collectModule(source, fixture.path, 'src/plugin.ts', code)
		const [compiled] = await source.contentCompilations()
		const entry = await publishWorkbenchContentArtifact(fixture.path, 'dist', compiled!)
		await writeWorkbenchContentDeploymentInventory(fixture.path, 'dist', [entry])
		await rm(resolve(fixture.path, 'src/guide.md'))

		const packaged = createWorkbenchSemanticLowering(fixture.path)
		await collectModule(packaged, fixture.path, 'src/plugin.ts', code)
		const [reused] = await packaged.contentCompilations()
		expect(reused?.digest).toBe(compiled?.digest)
		expect(reused?.contentSet).toEqual(compiled?.contentSet)
		expect(reused?.sources).toEqual([])
	})

	it('rejects a renderer scope that does not bind its generated descriptor', async () => {
		const files = fixtureFiles()
		files['src/settings.scope.ts'] = `
import { createWorkbenchRenderer } from '@pluxel/workbench/react'
import { ScopedWorkbench } from './workbench.ts'
export const settingsRenderer = createWorkbenchRenderer(ScopedWorkbench.other)
`
		files['src/settings.tsx'] = `
import { settingsRenderer } from './settings.scope.ts'
export default settingsRenderer.render(() => null)
`
		await using fixture = await createFixture(files)
		const code = `
import { Workbench, workbench } from '@pluxel/workbench'
export const ScopedWorkbench = workbench.define({ owner: OwnerRef, moduleUrl: import.meta.url, entries: {
	settings: workbench.view({
		renderer: './settings.tsx',
		placement: { kind: 'tab', label: 'Settings' },
	}),
	other: workbench.view({
		renderer: './picker.tsx',
		placement: { kind: 'tab', label: 'Other' },
	}),
} })
class SemanticPlugin {
	init() {
		this.ctx.service(Workbench).publish(ScopedWorkbench, { settings: () => ({}), other: () => ({}) })
	}
}
`
		const lowering = createWorkbenchSemanticLowering(fixture.path)
		await collectModule(lowering, fixture.path, 'src/workbench.ts', code)
		await expect(lowering.plans()).rejects.toThrow(
			'one createWorkbenchRenderer() bound to ScopedWorkbench.settings',
		)
	})

	it('rejects a namespace renderer factory bound to the wrong descriptor', async () => {
		const files = fixtureFiles()
		files['src/settings.tsx'] = `
import * as WorkbenchReact from '@pluxel/workbench/react'
import { ScopedWorkbench } from './workbench.ts'
const settingsRenderer = WorkbenchReact.createWorkbenchRenderer(ScopedWorkbench.other)
export default settingsRenderer.render(() => null)
`
		await using fixture = await createFixture(files)
		const code = `
import { Workbench, workbench } from '@pluxel/workbench'
export const ScopedWorkbench = workbench.define({ owner: OwnerRef, moduleUrl: import.meta.url, entries: {
	settings: workbench.view({
		renderer: './settings.tsx',
		placement: { kind: 'tab', label: 'Settings' },
	}),
	other: workbench.view({
		renderer: './picker.tsx',
		placement: { kind: 'tab', label: 'Other' },
	}),
} })
class SemanticPlugin {
	init() {
		this.ctx.service(Workbench).publish(ScopedWorkbench, { settings: () => ({}), other: () => ({}) })
	}
}
`
		const lowering = createWorkbenchSemanticLowering(fixture.path)
		await collectModule(lowering, fixture.path, 'src/workbench.ts', code)
		await expect(lowering.plans()).rejects.toThrow(
			'one createWorkbenchRenderer() bound to ScopedWorkbench.settings',
		)
	})

	it.each([
		{
			name: 'an extra runtime value beside inline types and the bound definition',
			settings: `
import { createWorkbenchRenderer } from '@pluxel/workbench/react'
import { type Shape, MixedWorkbench as Definition, serverOnly } from './mixed'
const scope = createWorkbenchRenderer(Definition.settings)
export default scope.render(() => serverOnly)
`,
			helper: undefined,
			expectedError: /only MixedWorkbench as a runtime value.*settings\.tsx/,
		},
		{
			name: 'a dynamic definition import',
			settings: `
export default async function Settings() {
	const { MixedWorkbench } = await import('./mixed')
	return MixedWorkbench.settings
}
			`,
			helper: undefined,
			expectedError:
				/src\/settings\.tsx[\s\S]*dynamic import[\s\S]*"\.\/mixed"[\s\S]*createWorkbenchRenderer\(MixedWorkbench\.settings\)/,
		},
		{
			name: 'a directly imported definition without a renderer scope',
			settings: `
import { MixedWorkbench } from './mixed'
export default function Settings() { return MixedWorkbench.settings }
`,
			helper: undefined,
			expectedError:
				/src\/settings\.tsx[\s\S]*"\.\/mixed"[\s\S]*requires one createWorkbenchRenderer\(\) bound to MixedWorkbench\.settings/,
		},
		{
			name: 'an indirect definition import',
			settings: `
import { descriptor } from './settings-helper'
export default function Settings() { return descriptor }
`,
			helper: `
import { MixedWorkbench } from './mixed'
export const descriptor = MixedWorkbench.settings
			`,
			expectedError:
				/src\/settings-helper\.ts[\s\S]*"\.\/mixed"[\s\S]*requires one createWorkbenchRenderer[\s\S]*createWorkbenchRenderer\(MixedWorkbench\.settings\)/,
		},
		{
			name: 'multiple server-definition boundaries',
			settings: `
import { first } from './settings-helper-a'
import { second } from './settings-helper-b'
export default function Settings() { return first ?? second }
`,
			helper: undefined,
			extraFiles: {
				'src/settings-helper-a.ts': `
import { MixedWorkbench } from './mixed'
export const first = MixedWorkbench.settings
`,
				'src/settings-helper-b.ts': `
import { MixedWorkbench } from './mixed'
export const second = MixedWorkbench.settings
`,
			},
			expectedError:
				/exactly one direct server definition import[\s\S]*settings-helper-a\.ts[\s\S]*settings-helper-b\.ts[\s\S]*createWorkbenchRenderer\(MixedWorkbench\.settings\)/,
		},
	])(
		'rejects $name from a renderer graph',
		async ({ settings, helper, extraFiles, expectedError }) => {
			const files = fixtureFiles()
			files['src/guide.md'] = '# Guide\n'
			files['src/settings.tsx'] = settings
			if (helper) files['src/settings-helper.ts'] = helper
			if (extraFiles) Object.assign(files, extraFiles)
			await using fixture = await createFixture(files)
			const code = `
import { Workbench, workbench } from '@pluxel/workbench'
export type Shape = { title: string }
export const serverOnly: Shape = { title: 'Server-only state' }
export const MixedWorkbench = workbench.define({ owner: OwnerRef, moduleUrl: import.meta.url, entries: {
	guide: workbench.content({
		document: './guide.md',
		placement: { kind: 'tab', label: 'Guide' },
	}),
	settings: workbench.view({
		renderer: './settings.tsx',
		placement: { kind: 'tab', label: 'Settings' },
	}),
} })
class SemanticPlugin {
	declare ctx: { service(definition: typeof Workbench): Workbench }
	init() { this.ctx.service(Workbench).publish(MixedWorkbench, { guide: () => ({}), settings: () => ({}) }) }
}
`
			const lowering = createWorkbenchSemanticLowering(fixture.path)
			await collectModule(lowering, fixture.path, 'src/mixed.ts', code)
			await expect(lowering.plans()).rejects.toThrow(expectedError)
		},
	)

	it('places an Attachment through its public re-exports without creating another producer', async () => {
		const files = fixtureFiles()
		files['src/provider.ts'] = `
import { workbench } from '@pluxel/workbench'
export const ProviderWorkbench = workbench.define({ owner: OwnerRef, moduleUrl: import.meta.url, entries: {
	picker: workbench.attachment({ renderer: './picker.tsx' }),
} })
`
		files['src/provider-public.ts'] =
			"export { ProviderWorkbench as FontTools } from './provider.ts'"
		files['src/provider-barrel.ts'] = "export * from './provider-public.ts'"
		files['src/provider-index.ts'] =
			"import { FontTools } from './provider-barrel.ts'; export { FontTools }"
		await using fixture = await createFixture(files)
		const code = `
import { Workbench, workbench } from '@pluxel/workbench'
import { FontTools } from './provider-index.ts'
export const SemanticWorkbench = workbench.define({ owner: OwnerRef, moduleUrl: import.meta.url, entries: {
	fonts: FontTools.picker.place({ kind: 'tab', label: 'Fonts' }),
} })
class SemanticPlugin {
	init() {
		this.ctx.service(Workbench).publish(SemanticWorkbench, { fonts: { provider: this.provider } })
	}
}
`
		const lowering = createWorkbenchSemanticLowering(fixture.path)
		await collectModule(lowering, fixture.path, 'src/plugin.ts', code)
		await expect(lowering.plans()).resolves.toEqual([])
	})

	it('atomically replaces repeated module collection while preserving cross-module ownership', async () => {
		await using fixture = await createFixture(fixtureFiles())
		const code = `
import { Workbench, workbench } from '@pluxel/workbench'
export const SemanticWorkbench = workbench.define({ owner: OwnerRef, moduleUrl: import.meta.url, entries: {
	settings: workbench.view({ renderer: './settings.tsx', placement: { kind: 'tab' } }),
} })
class SemanticPlugin {
	init() { this.ctx.service(Workbench).publish(SemanticWorkbench, { settings: () => ({}) }) }
}
`
		const lowering = createWorkbenchSemanticLowering(fixture.path)
		await Promise.all([
			collectModule(lowering, fixture.path, 'src/plugin.ts', code),
			collectModule(lowering, fixture.path, 'src/plugin.ts', code),
		])
		await expect(lowering.plans()).resolves.toHaveLength(1)

		await collectModule(
			lowering,
			fixture.path,
			'src/plugin.ts',
			'class SemanticPlugin { init() {} }\n',
		)
		await expect(lowering.plans()).resolves.toEqual([])

		await collectModule(lowering, fixture.path, 'src/plugin.ts', code)
		await expect(collectModule(lowering, fixture.path, 'src/other.ts', code)).rejects.toThrow(
			'duplicate Workbench publication ownership',
		)
	})

	it('retains unselected imported invalidations when switching the selected catalog', async () => {
		const otherOwner = parsePluginDefinitionAddress({
			entry: owner.entry,
			exportName: 'OtherPlugin',
		})
		const otherDefinition = (document: string) => `import { workbench } from '@pluxel/workbench'
export const OtherWorkbench = workbench.define({ owner: OwnerRef, moduleUrl: import.meta.url, entries: { guide: workbench.content({ document: '${document}', placement: { kind: 'tab', label: 'Other guide' } }) } })`
		await using fixture = await createFixture({
			...fixtureFiles(),
			'src/first-workbench.ts': `import { workbench } from '@pluxel/workbench'
export const FirstWorkbench = workbench.define({ owner: OwnerRef, moduleUrl: import.meta.url, entries: { guide: workbench.content({ document: './first.md', placement: { kind: 'tab', label: 'First guide' } }) } })`,
			'src/other-workbench.ts': otherDefinition('./other-before.md'),
			'src/first.md': '# First guide\n',
			'src/other-before.md': '# Other before\n',
			'src/other-after.md': '# Other after\n',
		})
		const lowering = createWorkbenchSemanticLowering(fixture.path)
		const id = resolve(fixture.path, 'src/owners.ts')
		const code = `
import { Workbench } from '@pluxel/workbench'
import { FirstWorkbench } from './first-workbench.ts'
import { OtherWorkbench } from './other-workbench.ts'
class SemanticPlugin { init() { this.ctx.service(Workbench).publish(FirstWorkbench) } }
class OtherPlugin { init() { this.ctx.service(Workbench).publish(OtherWorkbench) } }`
		await writeFile(id, code)
		await lowering.collect({
			id,
			code,
			ast: parseStandaloneWithLang(code, id)!,
			owners: [
				{ className: 'SemanticPlugin', definition: owner },
				{ className: 'OtherPlugin', definition: otherOwner },
			],
			resolve: async (source) =>
				source.startsWith('.') ? resolve(dirname(id), source) : undefined,
		})
		await expect(lowering.contentCompilations()).resolves.toHaveLength(2)
		const first = new Set([pluginDefinitionIndexKey(owner)])
		const other = new Set([pluginDefinitionIndexKey(otherOwner)])
		const [before] = await lowering.contentCompilations(other)
		expect(JSON.stringify(before!.contentSet)).toContain('Other before')
		const definitionPath = resolve(fixture.path, 'src/other-workbench.ts')
		await writeFile(definitionPath, otherDefinition('./other-after.md'))
		lowering.invalidate(definitionPath)
		await expect(lowering.contentCompilations(first)).resolves.toMatchObject([
			{ contentSet: { definition: owner } },
		])
		const [after] = await lowering.contentCompilations(other)
		expect(after?.digest).not.toBe(before?.digest)
		expect(JSON.stringify(after!.contentSet)).toContain('Other after')

		await writeFile(definitionPath, 'export const unfinished = true')
		lowering.invalidate(definitionPath)
		await expect(lowering.contentCompilations(first)).resolves.toHaveLength(1)
		await expect(lowering.contentCompilations(other)).rejects.toThrow('OtherWorkbench is missing')
		await writeFile(definitionPath, otherDefinition('./other-after.md'))
		await expect(lowering.contentCompilations(other)).resolves.toEqual([after])
	})

	it('refreshes imported definitions, renderer choices and failed reads in the same compiler', async () => {
		const content = `import { workbench } from '@pluxel/workbench'
export const SemanticWorkbench = workbench.define({ owner: OwnerRef, moduleUrl: import.meta.url, entries: {
 settings: workbench.content({ document: './guide.md', slots: { run: workbench.action({ label: 'Run' }) }, placement: { kind: 'tab', label: 'Settings' } }),
} })`
		const view = `import { workbench } from '@pluxel/workbench'
export const SemanticWorkbench = workbench.define({ owner: OwnerRef, moduleUrl: import.meta.url, entries: {
 settings: workbench.view({ renderer: './settings.tsx', placement: { kind: 'tab' } }),
} })`
		await using fixture = await createFixture({
			...fixtureFiles(),
			'src/workbench.ts': content,
			'src/guide.md': '# Guide\n\n::slot[run]\n',
		})
		const lowering = createWorkbenchSemanticLowering(fixture.path)
		const plugin = `
import { Workbench } from '@pluxel/workbench'
import { SemanticWorkbench } from './workbench.ts'
class SemanticPlugin { init() { this.ctx.service(Workbench).publish(SemanticWorkbench, { settings: () => ({}) }) } }`
		await collectModule(lowering, fixture.path, 'src/plugin.ts', plugin)
		await expect(lowering.plans()).resolves.toHaveLength(0)
		await expect(lowering.contentCompilations()).resolves.toHaveLength(1)
		const definitionPath = resolve(fixture.path, 'src/workbench.ts')
		await writeFile(definitionPath, view)
		lowering.invalidate(definitionPath)
		const [initialView] = await lowering.plans()
		expect(initialView).toBeDefined()
		const originalBridgePath = resolve(fixture.path, initialView!.entries[0]!.bridgeEntryPath)
		const originalBridge = await readFile(originalBridgePath, 'utf8')
		await expect(lowering.contentCompilations()).resolves.toHaveLength(0)

		await writeFile(definitionPath, view.replace('./settings.tsx', './picker.tsx'))
		lowering.invalidate(definitionPath)
		const [nextView] = await lowering.plans()
		expect(nextView?.buildRevision).not.toBe(initialView?.buildRevision)
		const bridge = await readFile(
			resolve(fixture.path, nextView!.entries[0]!.bridgeEntryPath),
			'utf8',
		)
		expect(bridge).toContain('picker.tsx')
		expect(nextView!.entries[0]!.bridgeEntryPath).not.toBe(initialView!.entries[0]!.bridgeEntryPath)
		expect(await readFile(originalBridgePath, 'utf8')).toBe(originalBridge)

		await writeFile(definitionPath, 'export const unfinished = true')
		lowering.invalidate(definitionPath)
		await expect(lowering.plans()).rejects.toThrow('SemanticWorkbench is missing')
		await writeFile(definitionPath, content)
		lowering.invalidate(definitionPath)
		await expect(lowering.plans()).resolves.toHaveLength(0)
		await expect(lowering.contentCompilations()).resolves.toHaveLength(1)

		// Removing an owner withdraws the entire desired tuple even though imported UI still exists.
		const pluginPath = resolve(fixture.path, 'src/plugin.ts')
		await rm(pluginPath)
		lowering.remove(pluginPath)
		await expect(lowering.contentCompilations()).resolves.toEqual([])
	})

	it.each(['replace', 'remove'] as const)(
		'does not let an in-flight collection write back after %s',
		async (operation) => {
			await using fixture = await createFixture({
				...fixtureFiles(),
				'src/guide.md': '# Guide\n',
			})
			const lowering = createWorkbenchSemanticLowering(fixture.path)
			const id = resolve(fixture.path, 'src/plugin.ts')
			const code = `import './delay.ts'
import { Workbench, workbench } from '@pluxel/workbench'
export const SemanticWorkbench = workbench.define({ owner: OwnerRef, moduleUrl: import.meta.url, entries: { guide: workbench.content({ document: './guide.md', placement: { kind: 'tab', label: 'Guide' } }) } })
class SemanticPlugin { init() { this.ctx.service(Workbench).publish(SemanticWorkbench) } }`
			const entered = Promise.withResolvers<void>()
			const release = Promise.withResolvers<void>()
			const pending = lowering.collect({
				id,
				code,
				ast: parseStandaloneWithLang(code, id)!,
				owners: [{ className: 'SemanticPlugin', definition: owner }],
				resolve: async () => {
					entered.resolve()
					await release.promise
					return undefined
				},
			})
			await entered.promise
			try {
				if (operation === 'replace')
					await collectModule(
						lowering,
						fixture.path,
						'src/plugin.ts',
						'export const ordinary = true',
					)
				else lowering.remove(id)
			} finally {
				release.resolve()
			}
			await pending
			await expect(lowering.contentCompilations()).resolves.toEqual([])
		},
	)

	it('discards an obsolete compilation result and its failed imported reads', async () => {
		await using fixture = await createFixture(fixtureFiles())
		const lowering = createWorkbenchSemanticLowering(fixture.path)
		await collectModule(
			lowering,
			fixture.path,
			'src/plugin.ts',
			`
import { Workbench } from '@pluxel/workbench'
import { SemanticWorkbench } from './missing.ts'
class SemanticPlugin { init() { this.ctx.service(Workbench).publish(SemanticWorkbench) } }`,
		)
		const obsolete = lowering.contentCompilations()
		lowering.remove(resolve(fixture.path, 'src/plugin.ts'))
		await expect(obsolete).resolves.toEqual([])
		await expect(lowering.contentCompilations()).resolves.toEqual([])
	})

	it('does not replace successful module facts when collection fails validation', async () => {
		await using fixture = await createFixture({ ...fixtureFiles(), 'src/guide.md': '# Guide\n' })
		const lowering = createWorkbenchSemanticLowering(fixture.path)
		const code = `import { Workbench, workbench } from '@pluxel/workbench'
export const SemanticWorkbench = workbench.define({ owner: OwnerRef, moduleUrl: import.meta.url, entries: { guide: workbench.content({ document: './guide.md', placement: { kind: 'tab', label: 'Guide' } }) } })
class SemanticPlugin { init() { this.ctx.service(Workbench).publish(SemanticWorkbench) } }`
		await collectModule(lowering, fixture.path, 'src/plugin.ts', code)
		const [before] = await lowering.contentCompilations()
		await expect(
			collectModule(
				lowering,
				fixture.path,
				'src/plugin.ts',
				code.replace('init() {', 'init() { if (true)'),
			),
		).rejects.toThrow('unconditional')
		lowering.invalidate()
		const [after] = await lowering.contentCompilations()
		expect(after?.digest).toBe(before?.digest)
	})

	it('requires a statically traceable binding for publication', async () => {
		await using fixture = await createFixture(fixtureFiles())
		const lowering = createWorkbenchSemanticLowering(fixture.path)
		await collectModule(
			lowering,
			fixture.path,
			'src/plugin.ts',
			`
import { Workbench, workbench } from '@pluxel/workbench'
class SemanticPlugin {
	init() { this.ctx.service(Workbench).publish(workbench.define({ owner: OwnerRef, moduleUrl: import.meta.url, entries: {} }), {}) }
}`,
		)
		await expect(lowering.plans()).rejects.toThrow('statically traceable')
	})

	it('rejects publication from a helper or PluginPart instead of the owning Plugin', async () => {
		await using fixture = await createFixture(fixtureFiles())
		const code = `
import { Workbench, workbench } from '@pluxel/workbench'
export const SemanticWorkbench = workbench.define({ owner: OwnerRef, moduleUrl: import.meta.url, entries: {} })
class CapabilityPart {
	init() { this.ctx.service(Workbench).publish(SemanticWorkbench, {}) }
}
class SemanticPlugin {}
`
		const lowering = createWorkbenchSemanticLowering(fixture.path)
		await expect(collectModule(lowering, fixture.path, 'src/plugin-part.ts', code)).rejects.toThrow(
			'only the owning @Plugin class may publish',
		)
	})

	it('derives build revision from the exact definition and renderer source graph', async () => {
		await using fixture = await createFixture(fixtureFiles())
		const source = (label: string) => `
import { Workbench, workbench } from '@pluxel/workbench'
export const SemanticWorkbench = workbench.define({ owner: OwnerRef, moduleUrl: import.meta.url, entries: {
	settings: workbench.view({
		renderer: './settings.tsx',
		placement: { kind: 'tab', label: ${JSON.stringify(label)} },
	}),
} })
class SemanticPlugin {
	init() { this.ctx.service(Workbench).publish(SemanticWorkbench, { settings: () => ({}) }) }
}
`
		const first = createWorkbenchSemanticLowering(fixture.path)
		await collectModule(first, fixture.path, 'src/plugin.ts', source('Settings'))
		const firstPlans = await first.plans()
		const firstRevision = firstPlans[0]!.buildRevision

		const definitionChanged = createWorkbenchSemanticLowering(fixture.path)
		await collectModule(definitionChanged, fixture.path, 'src/plugin.ts', source('Configuration'))
		const definitionPlans = await definitionChanged.plans()
		const definitionRevision = definitionPlans[0]!.buildRevision
		expect(definitionRevision).not.toBe(firstRevision)

		await writeFile(
			resolve(fixture.path, 'src/settings.tsx'),
			'export default function Settings() { return "changed" }\n',
		)
		const rendererChanged = createWorkbenchSemanticLowering(fixture.path)
		await collectModule(rendererChanged, fixture.path, 'src/plugin.ts', source('Configuration'))
		const rendererPlans = await rendererChanged.plans()
		const rendererRevision = rendererPlans[0]!.buildRevision
		expect(rendererRevision).not.toBe(definitionRevision)
	})

	it('fingerprints the resolved UI closure while ignoring unrelated lockfile updates', async () => {
		const registry = 'node_modules/@example/registry-ui'
		const dependency = 'node_modules/@example/theme'
		const manifest = (version: string) =>
			JSON.stringify({
				name: '@example/theme',
				type: 'module',
				version,
				exports: { './label': './label.js' },
			})
		await using fixture = await createFixture({
			...fixtureFiles(),
			'pnpm-lock.yaml': 'lockfileVersion: 9.0\n',
			[registry + '/package.json']: JSON.stringify({
				name: '@example/registry-ui',
				type: 'module',
				exports: './index.js',
				dependencies: { '@example/theme': '^1.0.0', '@example/cli': '1' },
				peerDependencies: { '@example/optional-peer': '1' },
				peerDependenciesMeta: { '@example/optional-peer': { optional: true } },
				optionalDependencies: { '@example/native': '^1.0.0' },
			}),
			[registry + '/index.js']: "export { label } from '@example/theme/label'",
			['node_modules/@example/cli/package.json']: JSON.stringify({
				name: '@example/cli',
				version: '1.0.0',
				bin: './bin.js',
				dependencies: { '@example/payload': '1' },
			}),
			'node_modules/@example/cli/bin.js': 'process.exit(0)',
			'node_modules/@example/payload/package.json': '{"name":"@example/payload","version":"1.0.0"}',
			[dependency + '/package.json']: manifest('1.0.0'),
			[dependency + '/label.js']: "export const label = 'Settings'",
			'src/settings.tsx': `import { label } from '@example/registry-ui'
export default function Settings() { return label }`,
		})
		await symlink(
			resolve(fixture.path, 'uninstalled-platform-package'),
			resolve(fixture.path, 'node_modules/@example/native'),
			'dir',
		)
		await symlink(
			resolve(fixture.path, 'uninstalled-peer'),
			resolve(fixture.path, 'node_modules/@example/optional-peer'),
			'dir',
		)
		const code = `
import { Workbench, workbench } from '@pluxel/workbench'
export const SemanticWorkbench = workbench.define({ owner: OwnerRef, moduleUrl: import.meta.url, entries: {
	settings: workbench.view({ renderer: './settings.tsx', placement: { kind: 'tab' } }),
} })
class SemanticPlugin {
	init() { this.ctx.service(Workbench).publish(SemanticWorkbench, { settings: () => ({}) }) }
}
`
		const revision = async () => {
			const lowering = createWorkbenchSemanticLowering(fixture.path)
			await collectModule(lowering, fixture.path, 'src/plugin.ts', code)
			const [plan] = await lowering.plans()
			return plan!.buildRevision
		}

		const before = await revision()
		await writeFile(
			resolve(fixture.path, 'pnpm-lock.yaml'),
			'lockfileVersion: 9.0\npackages:\n  unrelated: 2.0.0\n',
		)
		expect(await revision()).toBe(before)
		await writeFile(resolve(fixture.path, dependency, 'package.json'), manifest('1.1.0'))
		const updatedTheme = await revision()
		expect(updatedTheme).not.toBe(before)
		await writeFile(
			resolve(fixture.path, 'node_modules/@example/payload/package.json'),
			'{"name":"@example/payload","version":"1.1.0"}',
		)
		expect(await revision()).not.toBe(updatedTheme)
		await writeFile(
			resolve(fixture.path, 'src/settings.tsx'),
			"import '@example/cli'; export default () => null",
		)
		await expect(revision()).rejects.toThrow('@example/cli')

		await writeFile(
			resolve(fixture.path, 'src/settings.tsx'),
			"import '@example/native'; import { label } from '@example/registry-ui'; export default () => label",
		)
		await expect(revision()).rejects.toThrow('@example/native')
	})

	it('reuses only accepted source syntax across candidate forks and detects equal-length edits', async () => {
		const source = (name: string) => `import './${name}'
import './mirror'
export default () => null`
		await using fixture = await createFixture({
			...fixtureFiles(),
			'src/settings.tsx': source('one'),
			'src/mirror.ts': "import './one'",
			'src/one.ts': 'export const value = 1',
			'src/two.ts': 'export const value = 2',
		})
		const lowering = createWorkbenchSemanticLowering(fixture.path)
		await collectModule(
			lowering,
			fixture.path,
			'src/plugin.ts',
			`
import { Workbench, workbench } from '@pluxel/workbench'
export const One = workbench.define({ owner: OwnerRef, moduleUrl: import.meta.url, entries: {
	view: workbench.view({ renderer: './settings.tsx', placement: { kind: 'tab' } }),
} })
class SemanticPlugin { init() { this.ctx.service(Workbench).publish(One, {view: () => ({})}) } }
`,
		)
		const file = resolve(fixture.path, 'src/settings.tsx')
		const two = resolve(fixture.path, 'src/two.ts')
		using parse = vi.spyOn(compilerAst, 'parseModule')
		using lookup = vi.spyOn(resolver, 'resolveWithOxc')
		const parsed = () => parse.mock.calls.map(([, id]) => id)
		const lookups = () => lookup.mock.calls.filter(([, specifier]) => specifier === './one')
		const [first] = await lowering.compilations()
		expect(parsed()).toContain(file)
		expect(lookups()).toHaveLength(1)
		parse.mockClear()
		lookup.mockClear()

		const unchanged = lowering.fork()
		expect(await unchanged.lowering.compilations()).toEqual([first])
		expect(parsed()).toEqual([])
		expect(lookups()).toHaveLength(1)
		unchanged.commit(unchanged.changedModules())

		await writeFile(file, source('two'))
		const discarded = lowering.fork()
		const [other] = await discarded.lowering.compilations()
		expect(parsed().sort()).toEqual([file, two].sort())
		expect(other!.sources).toContain(two)
		expect(other!.runtimeRevision).not.toBe(first!.runtimeRevision)
		parse.mockClear()

		await writeFile(file, source('one'))
		expect(await lowering.compilations()).toEqual([first])
		expect(parsed()).toEqual([])
		await writeFile(file, source('two'))
		const accepted = lowering.fork()
		expect(await accepted.lowering.compilations()).toEqual([other])
		accepted.commit(accepted.changedModules())
		parse.mockClear()
		expect(await lowering.compilations()).toEqual([other])
		expect(parsed()).toEqual([])
	})

	it('separates import types from mixed re-exports and runtime dynamic imports', async () => {
		await using fixture = await createFixture({
			'entry.ts': `
export { type Row, count } from './mixed.ts'
export type { Label } from './labels.ts'
export type Options = import /* erased */ ('./options.ts').Options
`,
			'mixed.ts': `
export interface Row {}
export const count = () => import('./lazy.ts')
`,
			'lazy.ts': 'export const count = 1',
			'labels.ts': 'export type Label = string',
			'options.ts': 'export interface Options {}',
		})
		const path = (name: string) => resolve(fixture.path, name)
		const graph = await hashWorkbenchRuntimeGraph({
			root: fixture.path,
			entryPaths: [path('entry.ts')],
			packageMode: 'development',
		})
		expect(graph?.visited).toEqual(new Set(['entry.ts', 'mixed.ts', 'lazy.ts'].map(path)))
		expect(graph?.typeOnlyTargets).toEqual(new Set(['labels.ts', 'options.ts'].map(path)))
	})

	it('rechecks type targets without changing the runtime edge for the same specifier', async () => {
		await using fixture = await createFixture({
			...fixtureFiles(),
			'src/settings.tsx': `
import { value } from './shared.js'
import type { Props } from './shared.js'
export default (props: Props) => props.count + value
`,
			'src/shared.js': 'export const value = 1',
			'src/details.ts': `export interface Details { count: number; parent?: import('./shared.js').Props }`,
		})
		const lowering = createWorkbenchSemanticLowering(fixture.path)
		await collectModule(
			lowering,
			fixture.path,
			'src/plugin.ts',
			`
import { Workbench, workbench } from '@pluxel/workbench'
export const One = workbench.define({ owner: OwnerRef, moduleUrl: import.meta.url, entries: {
	view: workbench.view({ renderer: './settings.tsx', placement: { kind: 'tab' } }),
} })
class SemanticPlugin { init() { this.ctx.service(Workbench).publish(One, {view: () => ({})}) } }
`,
		)
		const types = resolve(fixture.path, 'src/shared.d.ts')
		const [initial] = await lowering.compilations()
		await writeFile(types, "export type Props = import('./details.ts').Details")
		lowering.invalidate()
		const [typed] = await lowering.compilations()
		expect(typed!.sources).toContain(types)
		expect(typed!.sources).toContain(resolve(fixture.path, 'src/details.ts'))
		expect(typed!.runtimeRevision).toBe(initial!.runtimeRevision)
		expect(typed!.plan.buildRevision).not.toBe(initial!.plan.buildRevision)
		await rm(types)
		lowering.invalidate()
		expect(await lowering.compilations()).toEqual([initial])
	})

	it('isolates producer revisions and refreshes shared runtime and type inputs', async () => {
		const other = parsePluginDefinitionAddress({ entry: owner.entry, exportName: 'OtherPlugin' })
		const renderer = (name: string) => `
import { value } from './shared'
import type { Options } from './options'
import '@pluxel/workbench/${name}'
export default function Render(props: Options) { return value + props.count }
`
		await using fixture = await createFixture({
			...fixtureFiles(),
			'src/shared.ts': 'export const value = 1',
			'src/options.ts': 'export interface Options { count: number }',
			'src/one.tsx': renderer('react'),
			'src/two.tsx': renderer('client'),
		})
		const lowering = createWorkbenchSemanticLowering(fixture.path)
		const id = resolve(fixture.path, 'src/owners.ts')
		const code = `
import { Workbench, workbench } from '@pluxel/workbench'
export const One = workbench.define({ owner: OwnerRef, moduleUrl: import.meta.url, entries: {
	view: workbench.view({ renderer: './one.tsx', placement: { kind: 'tab' } }),
} })
export const Two = workbench.define({ owner: OwnerRef, moduleUrl: import.meta.url, entries: {
	view: workbench.view({ renderer: './two.tsx', placement: { kind: 'tab' } }),
} })
class SemanticPlugin { init() { this.ctx.service(Workbench).publish(One, {view: () => ({})}) } }
class OtherPlugin { init() { this.ctx.service(Workbench).publish(Two, {view: () => ({})}) } }
`
		await writeFile(id, code)
		await lowering.collect({
			id,
			code,
			ast: parseStandaloneWithLang(code, id)!,
			owners: [owner, other].map((definition) => ({
				className: definition.exportName,
				definition,
			})),
			resolve: async () => undefined,
		})
		const initial = await lowering.compilations()
		expect(initial).toHaveLength(2)
		for (const item of initial) {
			const key = pluginDefinitionIndexKey(item.plan.definition)
			expect(await lowering.compilations(new Set([key]))).toEqual([item])
		}

		const previous = await lowering.compilations()
		using lookup = vi.spyOn(resolver, 'resolveWithOxc')
		const unrelated = resolve(fixture.path, 'src/unrelated.ts')
		lowering.invalidateArtifacts([`${unrelated}?t=1`])
		await collectModule(lowering, fixture.path, 'src/unrelated.ts', 'export const serverOnly = 1')
		const untouched = await lowering.compilations()
		for (const [i, item] of untouched.entries()) expect(item).toBe(previous[i])
		expect(lookup).not.toHaveBeenCalled()
		lookup.mockRestore()

		const options = resolve(fixture.path, 'src/options.ts')
		await writeFile(options, 'export interface Options { count: string }')
		lowering.invalidateArtifacts([options])
		const typed = await lowering.compilations()
		expect(typed).toHaveLength(2)
		for (const [i, item] of typed.entries()) {
			expect(item.runtimeRevision).toBe(initial[i]!.runtimeRevision)
			expect(item.plan.buildRevision).not.toBe(initial[i]!.plan.buildRevision)
		}

		const shared = resolve(fixture.path, 'src/shared.ts')
		await writeFile(shared, 'export const value = ;')
		lowering.invalidateArtifacts([shared])
		await expect(lowering.compilations()).rejects.toThrow('cannot verify renderer dependency')
		await writeFile(shared, 'export const value = 2')
		lowering.invalidateArtifacts([shared])
		const repaired = await lowering.compilations()
		expect(repaired).toHaveLength(2)
		for (const [i, item] of repaired.entries()) {
			expect(item.runtimeRevision).not.toBe(initial[i]!.runtimeRevision)
		}

		const one = resolve(fixture.path, 'src/one.tsx')
		await writeFile(one, renderer('react').replace('value +', 'value -'))
		lowering.invalidateArtifacts([one])
		const changed = await lowering.compilations()
		expect(changed).toHaveLength(2)
		const index = changed.findIndex((item) => item.plan.definition.exportName === 'SemanticPlugin')
		expect(changed[index]!.runtimeRevision).not.toBe(repaired[index]!.runtimeRevision)
		expect(changed[1 - index]).toBe(repaired[1 - index])

		lowering.invalidate()
		expect(await lowering.compilations()).toEqual(changed)
	})

	it('keeps runtimeRevision stable across backend/type-only edits, tracks query assets, and prunes generated revisions', async () => {
		const files = fixtureFiles()
		files['src/backend.ts'] = `
export interface BackendDto {
	readonly count: number
}
export function serverOnlyHelper() {
	return 'v1'
}
`
		files['src/driver.ts'] = 'export const driverRevision = 1\n'
		files['src/badge.css'] = '.badge { color: red; }\n'
		files['src/settings.tsx'] = `
import { createWorkbenchRenderer } from '@pluxel/workbench/react'
import { SemanticWorkbench } from './plugin.ts'
import type { BackendDto } from './backend.ts'
import badgeCss from './badge.css?inline'

export type SettingsBadgeDto = BackendDto
const settings = createWorkbenchRenderer(SemanticWorkbench.settings)
export default settings.render(function Settings() {
	const item: BackendDto = { count: badgeCss.length }
	return String(item.count)
})
`
		const pluginSource = `
import { Workbench, workbench } from '@pluxel/workbench'
import { driverRevision } from './driver.ts'
import type { BackendDto } from './backend.ts'

export type PluginDto = BackendDto
export const SemanticWorkbench = workbench.define({ owner: OwnerRef, moduleUrl: import.meta.url, entries: {
	settings: workbench.view({
		renderer: './settings.tsx',
		placement: { kind: 'tab', label: 'Settings' },
	}),
} })
class SemanticPlugin {
	init() {
		void driverRevision
		this.ctx.service(Workbench).publish(SemanticWorkbench, { settings: () => ({}) })
	}
}
`
		await using fixture = await createFixture(files)
		const compileOnce = async () => {
			const lowering = createWorkbenchSemanticLowering(fixture.path)
			await collectModule(lowering, fixture.path, 'src/plugin.ts', pluginSource)
			const [compilation] = await lowering.compilations()
			return compilation!
		}

		const initial = await compileOnce()
		const initialGeneratedDir = dirname(
			resolve(fixture.path, initial.plan.entries[0]!.bridgeEntryPath),
		)

		// Backend-only file imported by definition does not change runtimeRevision or generated path.
		await writeFile(resolve(fixture.path, 'src/driver.ts'), 'export const driverRevision = 2\n')
		const afterDriverEdit = await compileOnce()
		expect(afterDriverEdit.runtimeRevision).toBe(initial.runtimeRevision)
		expect(dirname(resolve(fixture.path, afterDriverEdit.plan.entries[0]!.bridgeEntryPath))).toBe(
			initialGeneratedDir,
		)

		// Type-only backend dependency keeps runtimeRevision stable while updating buildRevision.
		await writeFile(
			resolve(fixture.path, 'src/backend.ts'),
			`
export interface BackendDto {
	readonly count: number
	readonly label?: string
}
export function serverOnlyHelper() {
	return 'v2'
}
`,
		)
		const afterTypeEdit = await compileOnce()
		expect(afterTypeEdit.runtimeRevision).toBe(initial.runtimeRevision)
		expect(afterTypeEdit.plan.buildRevision).not.toBe(initial.plan.buildRevision)

		// Vite query-suffixed runtime asset (?inline) invalidates both runtimeRevision and buildRevision.
		await writeFile(resolve(fixture.path, 'src/badge.css'), '.badge { color: blue; }\n')
		const afterCssEdit = await compileOnce()
		expect(afterCssEdit.runtimeRevision).not.toBe(initial.runtimeRevision)
		expect(afterCssEdit.plan.buildRevision).not.toBe(afterTypeEdit.plan.buildRevision)

		// Generating more than 3 distinct runtime revisions prunes older directories.
		let latest = afterCssEdit
		for (const color of ['green', 'purple', 'orange', 'black']) {
			await writeFile(resolve(fixture.path, 'src/badge.css'), `.badge { color: ${color}; }\n`)
			latest = await compileOnce()
		}
		const generatedProducerDir = resolve(
			fixture.path,
			'.pluxel/workbench-generated',
			latest.plan.producer,
		)
		const remaining = await readdir(generatedProducerDir)
		expect(remaining.length).toBeLessThanOrEqual(3)
		expect(remaining).toContain(latest.runtimeRevision)
	})

	it('supports workbench.stateView, explicit dialog action forms, and rejects positional workbench.define()', async () => {
		const files = fixtureFiles()
		files['src/guide.md'] = '# Ops\n\n::slot[confirmAction]\n'
		files['src/settings.tsx'] = `
import { createWorkbenchRenderer } from '@pluxel/workbench/react'
import { SemanticWorkbench } from './plugin.ts'
const renderer = createWorkbenchRenderer(SemanticWorkbench.dashboard)
export default renderer.render(function Dashboard() { return null })
`
		await using fixture = await createFixture(files)
		const code = `
import { Workbench, workbench } from '@pluxel/workbench'
const InputSchema = {}
export const SemanticWorkbench = workbench.define({
	owner: OwnerRef,
	moduleUrl: import.meta.url,
	entries: {
		dashboard: workbench.stateView({
			renderer: './settings.tsx',
			placement: { kind: 'tab', label: 'Dashboard' },
		}),
		guide: workbench.content({
			document: './guide.md',
			slots: {
				confirmAction: workbench.action({ label: 'Run', input: InputSchema, form: 'dialog' }),
			},
			placement: { kind: 'tab', label: 'Guide' },
		}),
	},
})
class SemanticPlugin {
	init() { this.ctx.service(Workbench).publish(SemanticWorkbench, { dashboard: () => ({}), guide: () => ({}) }) }
}
`
		const lowering = createWorkbenchSemanticLowering(fixture.path)
		await collectModule(lowering, fixture.path, 'src/plugin.ts', code)
		const plans = await lowering.plans()
		expect(plans).toHaveLength(1)
		const generatedDir = dirname(resolve(fixture.path, plans[0]!.entries[0]!.bridgeEntryPath))
		const projection = await readFile(resolve(generatedDir, 'dashboard.definition.ts'), 'utf-8')
		expect(projection).toContain('workbench.stateView(')
		expect(projection).toContain('owner: { definitionAddress: () => (')
		expect(projection).toContain('moduleUrl: import.meta.url')
		const [content] = await lowering.contentCompilations()
		expect(content!.contentSet.entries[0]!.content.slots).toEqual([
			{
				kind: 'action',
				key: 'confirmAction',
				display: 'block',
				label: 'Run',
				input: 'dialog',
			},
		])

		const positionalLowering = createWorkbenchSemanticLowering(fixture.path)
		await collectModule(
			positionalLowering,
			fixture.path,
			'src/positional.ts',
			`
import { Workbench, workbench } from '@pluxel/workbench'
export const LegacyWorkbench = workbench.define(import.meta.url, {
	guide: workbench.content({ document: './guide.md', placement: { kind: 'tab', label: 'Guide' } }),
})
class SemanticPlugin {
	init() { this.ctx.service(Workbench).publish(LegacyWorkbench) }
}
`,
		)
		await expect(positionalLowering.contentCompilations()).rejects.toThrow(
			'workbench.define() requires one options object { owner, moduleUrl, entries }',
		)
	})
})
