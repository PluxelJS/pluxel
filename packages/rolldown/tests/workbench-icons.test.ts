import { readFile } from 'node:fs/promises'
import { resolve } from 'pathe'
import { createFixture } from 'fs-fixture'
import { describe, expect, it } from 'vitest'
import {
	parseWorkbenchIconGlyph,
	WORKBENCH_ICON_MAX_BYTES,
	WORKBENCH_ICON_MAX_PATHS,
} from '@pluxel/workbench/internal/transport'
import {
	readWorkbenchDefinitionIcons,
	type AnyWorkbenchDefinition,
} from '@pluxel/workbench/internal'
import { __attachWorkbenchIcons } from '@pluxel/workbench/internal/toolchain'
import { parseStandaloneWithLang } from '../src/compiler/ast'
import { lintPluginPackage } from '../src/lint/package'
import {
	analyzeWorkbenchDefinitionIcons,
	WorkbenchIconLoweringError,
	workbenchIconsPlugin,
} from '../src/workbench/icon-lowering'
import { listCanonicalWorkbenchIconNames, resolveWorkbenchIconGlyph } from '../src/workbench/icons'

describe('Workbench Tabler outline icons & build-time lowering', () => {
	it('compiles every canonical Tabler outline icon into a valid bounded WorkbenchIconGlyph', () => {
		const names = listCanonicalWorkbenchIconNames()
		expect(names.length).toBeGreaterThan(5_000)

		let maxPaths = 0
		let maxBytes = 0
		const encoder = new TextEncoder()

		for (const name of names) {
			const resolved = resolveWorkbenchIconGlyph(name)
			if (resolved.ok === false) {
				throw new Error(`failed to compile canonical icon "${name}": ${resolved.message}`)
			}
			// Every compiled glyph must pass the strict client-side parser identically.
			const validated = parseWorkbenchIconGlyph(resolved.glyph, name)
			expect(validated.paths.length).toBeGreaterThan(0)
			expect(validated.paths.length).toBeLessThanOrEqual(WORKBENCH_ICON_MAX_PATHS)
			const bytes = encoder.encode(JSON.stringify(validated)).byteLength
			expect(bytes).toBeLessThanOrEqual(WORKBENCH_ICON_MAX_BYTES)
			if (validated.paths.length > maxPaths) maxPaths = validated.paths.length
			if (bytes > maxBytes) maxBytes = bytes
		}

		// Explicitly verify <defs>/<use> icons and special-attribute icons compiled cleanly.
		for (const special of [
			'brand-livewire',
			'brand-mailgun',
			'file-isr',
			'accessible',
			'brand-parsinta',
		]) {
			const res = resolveWorkbenchIconGlyph(special)
			expect(res.ok).toBe(true)
		}
		const parsinta = resolveWorkbenchIconGlyph('brand-parsinta')
		expect(parsinta.ok && parsinta.glyph.paths.some((p) => p.opacity === 0.5)).toBe(true)
		const accessible = resolveWorkbenchIconGlyph('accessible')
		expect(accessible.ok && accessible.glyph.paths.some((p) => p.fill === 'currentColor')).toBe(
			true,
		)
		expect(maxPaths).toBeLessThanOrEqual(WORKBENCH_ICON_MAX_PATHS)
		expect(maxBytes).toBeLessThanOrEqual(WORKBENCH_ICON_MAX_BYTES)
	})

	it('keeps packages/workbench icon-names.ts in exact sync with @iconify-json/tabler canonical outline icons', async () => {
		const iconNamesPath = resolve(
			import.meta.dirname,
			'../../workbench/src/workbench/icon-names.ts',
		)
		const source = await readFile(iconNamesPath, 'utf8')
		const declared = [...source.matchAll(/\t\| '([^']+)'/g)].map((match) => match[1]!)
		expect(declared).toEqual(listCanonicalWorkbenchIconNames())
	})

	it('rejects filled variants, official aliases, invalid formats, and typos with actionable suggestions', () => {
		const filled = resolveWorkbenchIconGlyph('shield-lock-filled')
		expect(filled).toMatchObject({
			ok: false,
			reason: 'filled_variant',
			canonical: 'shield-lock',
			suggestions: ['shield-lock'],
			message: expect.stringContaining('Use "shield-lock" instead'),
		})

		const alias = resolveWorkbenchIconGlyph('2fa')
		expect(alias).toMatchObject({
			ok: false,
			reason: 'alias',
			canonical: 'auth-2fa',
			suggestions: ['auth-2fa'],
			message: expect.stringContaining('Tabler alias for "auth-2fa"'),
		})

		const aliasNum = resolveWorkbenchIconGlyph('123')
		expect(aliasNum).toMatchObject({
			ok: false,
			reason: 'alias',
			canonical: 'number-123',
		})

		const typo = resolveWorkbenchIconGlyph('sheild-lock')
		expect(typo).toMatchObject({
			ok: false,
			reason: 'unknown',
			suggestions: expect.arrayContaining(['shield-lock']),
			message: expect.stringContaining('Did you mean'),
		})

		const badFormat = resolveWorkbenchIconGlyph('IconShieldLock')
		expect(badFormat).toMatchObject({
			ok: false,
			reason: 'invalid_format',
			canonical: 'shield-lock',
		})
	})

	it('lowers views, stateViews, content, attachment placements, group icons, and cross-module helpers', async () => {
		await using fixture = await createFixture({
			'src/helpers.ts': [
				`export const SHARED_ICON = 'radar'`,
				`export function makeTabPlacement(icon: string, groupIcon: string) {`,
				`  return {`,
				`    kind: 'tab' as const,`,
				`    label: 'Ops',`,
				`    icon,`,
				`    group: { id: 'ops', label: 'Operations', icon: groupIcon },`,
				`  }`,
				`}`,
			].join('\n'),
			'src/workbench.ts': [
				`import { definePluginRef } from '@pluxel/core'`,
				`import { workbench } from '@pluxel/workbench'`,
				`import { FontsWorkbench } from '@pluxel/plugin-fonts/workbench'`,
				`import { makeTabPlacement, SHARED_ICON } from './helpers'`,
				`const Ref = definePluginRef<any>()`,
				`export const DemoWorkbench = workbench.define({`,
				`  owner: Ref,`,
				`  moduleUrl: import.meta.url,`,
				`  entries: {`,
				`    overview: workbench.view({ renderer: './overview.tsx', placement: makeTabPlacement(SHARED_ICON, 'cpu') }),`,
				`    live: workbench.stateView({ renderer: './live.tsx', placement: { kind: 'route', path: '/live', title: 'Live', icon: 'activity', navigation: { label: 'Live', group: { id: 'monitor', label: 'Monitor', icon: 'gauge' } } } }),`,
				`    guide: workbench.content({ document: './guide.md', placement: { kind: 'panel', region: 'right', label: 'Guide', icon: 'book' } }),`,
				`    fonts: FontsWorkbench.selection.place({ kind: 'tab', label: 'Fonts', icon: 'typography' }),`,
				`  },`,
				`})`,
				`export const IconlessWorkbench = workbench.define({`,
				`  owner: Ref,`,
				`  moduleUrl: import.meta.url,`,
				`  entries: {`,
				`    picker: workbench.attachment({ renderer: './picker.tsx' }),`,
				`  },`,
				`})`,
			].join('\n'),
		})

		const file = resolve(fixture.path, 'src/workbench.ts')
		const code = await readFile(file, 'utf8')
		const watched: string[] = []
		const plugin = workbenchIconsPlugin()
		const handler =
			typeof plugin.transform === 'function' ? plugin.transform : plugin.transform!.handler

		const transformed = await handler.call(
			{
				resolve: async (source: string) =>
					source === './helpers'
						? { id: resolve(fixture.path, 'src/helpers.ts'), external: false }
						: null,
				addWatchFile: (watchPath: string) => watched.push(watchPath),
				error: (message: string) => {
					throw new Error(message)
				},
			} as never,
			code,
			file,
			{ moduleType: 'ts' } as never,
		)

		expect(transformed).toBeTruthy()
		expect(watched).toEqual([resolve(fixture.path, 'src/helpers.ts')])
		const outputCode =
			typeof transformed === 'string'
				? transformed
				: transformed && typeof transformed === 'object' && typeof transformed.code === 'string'
					? transformed.code
					: ''
		expect(outputCode).toContain(
			`import { __attachWorkbenchIcons as __pluxelAttachWorkbenchIcons } from "@pluxel/workbench/internal/toolchain";`,
		)
		expect(outputCode).toContain('__pluxelAttachWorkbenchIcons(workbench.define(')
		// Iconless attachment-only definition is NOT wrapped
		expect(outputCode).toContain('export const IconlessWorkbench = workbench.define(')

		// Verify lowered keys are sorted & deduplicated
		const ast = parseStandaloneWithLang(code, file)!
		const lowerings = await analyzeWorkbenchDefinitionIcons({ id: file, code, ast })
		expect(lowerings).toHaveLength(2)
		expect(Object.keys(lowerings[0]!.icons)).toEqual([
			'activity',
			'book',
			'cpu',
			'gauge',
			'radar',
			'typography',
		])
		expect(Object.keys(lowerings[1]!.icons)).toEqual([])

		// Verify the lowered glyphs roundtrip through real __attachWorkbenchIcons + readWorkbenchDefinitionIcons
		const { workbench } = await import('@pluxel/workbench')
		const { parsePluginDefinitionAddress } = await import('@pluxel/core')
		const owner = {
			definitionAddress: () =>
				parsePluginDefinitionAddress({
					entry: { kind: 'package-root', packageName: '@example/roundtrip' },
					exportName: 'DemoPlugin',
				}),
		} as never
		const def = __attachWorkbenchIcons(
			workbench.define({
				owner,
				moduleUrl: import.meta.url,
				entries: {
					overview: workbench.view({
						renderer: './overview.tsx',
						placement: {
							kind: 'tab',
							label: 'Ops',
							icon: 'radar',
							group: { id: 'ops', label: 'Operations', icon: 'cpu' },
						},
					}),
				},
			}) as AnyWorkbenchDefinition,
			{ radar: lowerings[0]!.icons.radar!, cpu: lowerings[0]!.icons.cpu! },
		)
		expect(readWorkbenchDefinitionIcons(def)).toEqual({
			radar: lowerings[0]!.icons.radar,
			cpu: lowerings[0]!.icons.cpu,
		})
	})

	it('rejects dynamic icon expressions and invalid icons in imported helpers with helper locations', async () => {
		await using fixture = await createFixture({
			'src/bad-helper.ts': `export function badTab() {\n  return { kind: 'tab', label: 'Bad', icon: '2fa' }\n}\n`,
			'src/from-helper.ts': [
				`import { workbench } from '@pluxel/workbench'`,
				`import { badTab } from './bad-helper'`,
				`export const Wb = workbench.define({`,
				`  owner: Ref,`,
				`  moduleUrl: import.meta.url,`,
				`  entries: { a: workbench.view({ renderer: './a.tsx', placement: badTab() }) },`,
				`})`,
			].join('\n'),
			'src/dynamic-icon.ts': [
				`import { workbench } from '@pluxel/workbench'`,
				`declare function getIcon(): string`,
				`export const Wb = workbench.define({`,
				`  owner: Ref,`,
				`  moduleUrl: import.meta.url,`,
				`  entries: { a: workbench.view({ renderer: './a.tsx', placement: { kind: 'tab', label: getLabel(), icon: getIcon() } }) },`,
				`})`,
			].join('\n'),
			'src/dynamic-label-static-icon.ts': [
				`import { workbench } from '@pluxel/workbench'`,
				`declare function getLabel(): string`,
				`export const Wb = workbench.define({`,
				`  owner: Ref,`,
				`  moduleUrl: import.meta.url,`,
				`  entries: { a: workbench.view({ renderer: './a.tsx', placement: { kind: 'tab', label: getLabel(), icon: 'radar' } }) },`,
				`})`,
			].join('\n'),
		})

		const helperConsumer = resolve(fixture.path, 'src/from-helper.ts')
		const helperConsumerCode = await readFile(helperConsumer, 'utf8')
		await expect(
			analyzeWorkbenchDefinitionIcons({
				id: helperConsumer,
				code: helperConsumerCode,
				ast: parseStandaloneWithLang(helperConsumerCode, helperConsumer)!,
			}),
		).rejects.toSatisfy((error: unknown) => {
			return (
				error instanceof WorkbenchIconLoweringError &&
				error.diagnostic.file === resolve(fixture.path, 'src/bad-helper.ts') &&
				error.message.includes('Tabler alias for "auth-2fa"') &&
				error.message.includes('bad-helper.ts:2:')
			)
		})

		const dynamicFile = resolve(fixture.path, 'src/dynamic-icon.ts')
		const dynamicCode = await readFile(dynamicFile, 'utf8')
		await expect(
			analyzeWorkbenchDefinitionIcons({
				id: dynamicFile,
				code: dynamicCode,
				ast: parseStandaloneWithLang(dynamicCode, dynamicFile)!,
			}),
		).rejects.toThrow('must be a static Tabler outline icon string')

		// Dynamic non-icon field (e.g. i18n label) still lowers static icon cleanly
		const staticIconFile = resolve(fixture.path, 'src/dynamic-label-static-icon.ts')
		const staticIconCode = await readFile(staticIconFile, 'utf8')
		const result = await analyzeWorkbenchDefinitionIcons({
			id: staticIconFile,
			code: staticIconCode,
			ast: parseStandaloneWithLang(staticIconCode, staticIconFile)!,
		})
		expect(Object.keys(result[0]!.icons)).toEqual(['radar'])
	})

	it('fails pluxel lint (lintPluginPackage) when a plugin declares an invalid or filled Workbench icon', async () => {
		await using fixture = await createFixture({
			'package.json': JSON.stringify(
				{
					name: '@example/bad-icon-plugin',
					version: '1.0.0',
					type: 'module',
					exports: {
						'.': {
							'@pluxel/hmr': './src/index.ts',
							types: './dist/index.d.mts',
							default: './dist/index.mjs',
						},
						'./control': {
							types: './dist/control/index.d.mts',
							import: './dist/control/index.mjs',
							default: './dist/control/index.mjs',
						},
					},
					publishConfig: {
						exports: {
							'.': {
								types: './dist/index.d.mts',
								default: './dist/index.mjs',
							},
							'./control': {
								types: './dist/control/index.d.mts',
								import: './dist/control/index.mjs',
								default: './dist/control/index.mjs',
							},
						},
					},
					peerDependencies: {
						'@pluxel/core': '^1.0.0',
						'@pluxel/workbench': '^1.0.0',
					},
				},
				null,
				2,
			),
			'src/workbench.ts': [
				`import { definePluginRef } from '@pluxel/core'`,
				`import { workbench } from '@pluxel/workbench'`,
				`import type { BadIconPlugin } from './index.ts'`,
				`const Ref = definePluginRef<BadIconPlugin>()`,
				`export const BadWorkbench = workbench.define({`,
				`  owner: Ref,`,
				`  moduleUrl: import.meta.url,`,
				`  entries: {`,
				`    overview: workbench.content({`,
				`      document: './guide.md',`,
				`      placement: { kind: 'tab', label: 'Guide', icon: 'shield-lock-filled' },`,
				`    }),`,
				`  },`,
				`})`,
			].join('\n'),
			'src/guide.md': '# Guide\n',
			'src/index.ts': [
				`import { BasePlugin, defineServiceRef, Plugin } from '@pluxel/core'`,
				`import type { Workbench } from '@pluxel/workbench'`,
				`import { BadWorkbench } from './workbench.ts'`,
				`const WorkbenchRef = defineServiceRef<Workbench>()`,
				`@Plugin({ displayName: 'Bad Icon' })`,
				`export class BadIconPlugin extends BasePlugin {`,
				`  protected override init(): void {`,
				`    this.ctx.service(WorkbenchRef)?.publish(BadWorkbench)`,
				`  }`,
				`}`,
			].join('\n'),
		})

		await expect(
			lintPluginPackage({
				root: fixture.path,
				fix: false,
				log: () => {},
			}),
		).rejects.toThrow(/workbench\.ts:11:.*filled variant.*Use "shield-lock" instead/)
	})
})
