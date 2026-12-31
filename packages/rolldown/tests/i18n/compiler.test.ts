import { execFileSync } from 'node:child_process'
import { readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createFixture } from 'fs-fixture'
import { rolldown } from 'rolldown'
import { describe, expect, it } from 'vitest'
import { i18nRolldownPlugin } from '../../src/i18n/rolldown-plugin.ts'
import {
	compilePluxelParaglide,
	ensureParaglideForImport,
	PLUXEL_PARAGLIDE_OUTDIR,
	PLUXEL_PARAGLIDE_SETTINGS,
	readPluxelParaglideProject,
} from '../../src/i18n/compiler.ts'
import { typecheckProject } from '../../src/typescript/typecheck.ts'

const messageFormat = fileURLToPath(import.meta.resolve('@inlang/plugin-message-format'))
const packageManifest = JSON.stringify({
	type: 'module',
	imports: {
		'#i18n': './.pluxel/i18n/index.js',
		'#i18n/messages': './.pluxel/i18n/messages.js',
	},
})

function settings(
	pathPattern: unknown,
	options: { baseLocale?: string; locales?: string[]; modules?: string[] } = {},
) {
	return JSON.stringify({
		baseLocale: options.baseLocale ?? 'en',
		locales: options.locales ?? ['en', 'zh', 'zh-Hant', 'zh-Hant-HK', 'zh-CN'],
		modules: options.modules ?? [messageFormat],
		'plugin.inlang.messageFormat': { pathPattern },
	})
}

function runModule(packageRoot: string, code: string): unknown {
	return JSON.parse(
		execFileSync(process.execPath, ['--input-type=module', '--eval', code], {
			cwd: packageRoot,
			encoding: 'utf8',
		}),
	)
}

describe('package Paraglide compiler', () => {
	it('isolates concurrent packages and makes native messages and locale types available on a clean checkout', async () => {
		await using fixture = await createFixture({
			'first/package.json': packageManifest,
			[`first/${PLUXEL_PARAGLIDE_SETTINGS}`]: settings('./messages/{locale}.json'),
			'first/messages/en.json': JSON.stringify({
				hello: 'Hello {name}',
				groups: { count: '{count} groups' },
			}),
			'first/messages/zh-CN.json': JSON.stringify({
				hello: '你好 {name}',
				groups: { count: '{count} 组' },
			}),
			'first/types.ts': [
				"import { baseLocale, resolveLocale, type Locale } from '#i18n'",
				"import { hello, m } from '#i18n/messages'",
				'// @ts-expect-error messages have one entry',
				"import { m as misplaced } from '#i18n'",
				"const base: 'en' = baseLocale",
				'const locale: Locale = resolveLocale(undefined)',
				"m['groups.count']({ count: 3 }, { locale })",
				"hello({ name: 'Plugin' }, { locale: base })",
				'// @ts-expect-error message input must contain the declared name',
				'm.hello({}, { locale })',
				'// @ts-expect-error locale must be supported by this package',
				"m.hello({ name: 'Plugin' }, { locale: 'fr' })",
			].join('\n'),
			'second/package.json': packageManifest,
			[`second/${PLUXEL_PARAGLIDE_SETTINGS}`]: settings(
				['./catalogs/{locale}/shared.json', './catalogs/{languageTag}/plugin.json'],
				{ locales: ['en', 'de'] },
			),
			'second/catalogs/en/shared.json': JSON.stringify({ hello: 'Shared' }),
			'second/catalogs/en/plugin.json': JSON.stringify({ hello: 'Plugin override' }),
			'second/catalogs/fr/shared.json': '{}',
			'second/catalogs/en/ignored.json': '{}',
		})

		const firstRoot = resolve(fixture.path, 'first')
		const secondRoot = resolve(fixture.path, 'second')
		const [first, second, joined] = await Promise.all([
			compilePluxelParaglide(firstRoot),
			compilePluxelParaglide(secondRoot),
			compilePluxelParaglide(firstRoot),
		])
		expect(first).toBeDefined()
		expect(second).toBeDefined()
		expect(joined).toBe(first)
		expect(first?.outdir).toBe(resolve(firstRoot, PLUXEL_PARAGLIDE_OUTDIR))
		expect(second?.fingerprint).not.toBe(first?.fingerprint)
		expect(second?.sources).toEqual([
			resolve(secondRoot, 'catalogs/en/plugin.json'),
			resolve(secondRoot, 'catalogs/en/shared.json'),
			resolve(secondRoot, PLUXEL_PARAGLIDE_SETTINGS),
		])
		expect(second?.watchRoots).toContain(resolve(secondRoot, 'catalogs/de'))
		expect(second?.matchesSource(resolve(secondRoot, 'catalogs/de/plugin.json'))).toBe(true)
		expect(second?.matchesSource(resolve(secondRoot, 'catalogs/en/ignored.json'))).toBe(false)
		expect(second?.matchesSource(resolve(secondRoot, 'catalogs/fr/shared.json'))).toBe(false)

		expect(
			runModule(
				firstRoot,
				`import { resolveLocale } from '#i18n'
				import { m } from '#i18n/messages'
				const locale = resolveLocale(' ZH_cn ')
				console.log(JSON.stringify([
					m.hello({ name: 'Plugin' }, { locale }),
					m['groups.count']({ count: 3 }, { locale }),
					...['zh-Hant-HK', 'zh_Hant_TW', 'zh-SG', 'es-MX', null].map(resolveLocale),
				]))`,
			),
		).toEqual(['你好 Plugin', '3 组', 'zh-Hant-HK', 'zh-Hant', 'zh', 'en', 'en'])
		expect(
			runModule(
				secondRoot,
				`import { m } from '#i18n/messages'
				console.log(JSON.stringify(m.hello()))`,
			),
		).toBe('Plugin override')
		const firstTypes = typecheckProject({
			cwd: firstRoot,
			tsconfig: {
				compilerOptions: {
					noEmit: true,
					strict: true,
					skipLibCheck: true,
					module: 'ESNext',
					moduleResolution: 'Bundler',
				},
				files: ['types.ts'],
			},
		})
		expect(firstTypes.format()).toBe('')
	})

	it('keeps last successful output on input failure and repairs stale or missing output', async () => {
		await using fixture = await createFixture({
			'package.json': packageManifest,
			[PLUXEL_PARAGLIDE_SETTINGS]: settings('./translations/{locale}.json', {
				locales: ['en', 'de'],
			}),
			'translations/en.json': '{"hello":"Hello"}',
			'translations/de.json': '{"hello":"Hallo"}',
		})
		const initial = await compilePluxelParaglide(fixture.path)
		const outdir = resolve(fixture.path, PLUXEL_PARAGLIDE_OUTDIR)
		const index = resolve(outdir, 'index.js')
		const declaration = resolve(outdir, 'index.d.ts')
		const time = new Date('2000-01-01T00:00:00Z')
		await Promise.all([utimes(index, time, time), utimes(declaration, time, time)])
		const translation = resolve(fixture.path, 'translations/de.json')
		const original = await readFile(resolve(outdir, 'messages/de.js'), 'utf8')

		await writeFile(translation, '{"hello":')
		const discoverable = await readPluxelParaglideProject(fixture.path)
		expect(discoverable?.sources).toContain(translation)
		await expect(compilePluxelParaglide(fixture.path)).rejects.toThrow('Failed to compile')
		expect(await readFile(resolve(outdir, 'messages/de.js'), 'utf8')).toBe(original)

		await writeFile(translation, '{"hello":"Guten Tag"}')
		const changed = await compilePluxelParaglide(fixture.path)
		expect(changed?.fingerprint).not.toBe(initial?.fingerprint)
		expect(await readFile(resolve(outdir, 'messages/de.js'), 'utf8')).toContain('Guten Tag')
		const [runtimeEntry, declarations] = await Promise.all([stat(index), stat(declaration)])
		expect(runtimeEntry.mtimeMs).toBe(time.valueOf())
		expect(declarations.mtimeMs).toBe(time.valueOf())
		expect(await compilePluxelParaglide(fixture.path)).toBe(changed)

		await rm(resolve(outdir, 'runtime.js'))
		const repaired = await compilePluxelParaglide(fixture.path)
		expect(repaired?.fingerprint).toBe(changed?.fingerprint)
		expect(await readFile(resolve(outdir, 'runtime.js'), 'utf8')).not.toContain('node:async_hooks')

		await writeFile(
			resolve(fixture.path, PLUXEL_PARAGLIDE_SETTINGS),
			settings('./translations/{locale}.json', { locales: ['en'] }),
		)
		await compilePluxelParaglide(fixture.path)
		await expect(stat(resolve(outdir, 'messages/de.js'))).rejects.toMatchObject({ code: 'ENOENT' })
	})

	it.each([{ admin: './messages/{locale}/admin.json' }, './messages/{locale}/*.json'])(
		'fails settings with unsupported pathPattern %j',
		async (pathPattern) => {
			await using fixture = await createFixture({
				'package.json': packageManifest,
				[PLUXEL_PARAGLIDE_SETTINGS]: settings(pathPattern),
			})
			await expect(compilePluxelParaglide(fixture.path)).rejects.toThrow(
				'list each split catalog explicitly',
			)
		},
	)

	it('fails a declared module import before publishing generated output', async () => {
		await using fixture = await createFixture({
			'package.json': packageManifest,
			[PLUXEL_PARAGLIDE_SETTINGS]: settings('./messages/{locale}.json', {
				modules: ['./missing-module.js'],
			}),
		})
		await expect(compilePluxelParaglide(fixture.path)).rejects.toThrow('missing-module.js')
		await expect(stat(resolve(fixture.path, PLUXEL_PARAGLIDE_OUTDIR))).rejects.toMatchObject({
			code: 'ENOENT',
		})
	})

	it('generates type-safe text() resolvers with independent per-package locale fallback', async () => {
		await using fixture = await createFixture({
			'package.json': JSON.stringify({ type: 'module' }),
			'pkg-a/package.json': packageManifest,
			[`pkg-a/${PLUXEL_PARAGLIDE_SETTINGS}`]: settings('./messages/{locale}.json', {
				baseLocale: 'zh-CN',
				locales: ['zh-CN', 'en'],
			}),
			'pkg-a/messages/en.json': JSON.stringify({
				title: 'Remove entry',
				nested: { label: 'Confirm' },
				hello: 'Hello {name}',
			}),
			'pkg-a/messages/zh-CN.json': JSON.stringify({
				title: '删除条目',
				nested: { label: '确认' },
				hello: '你好 {name}',
			}),
			'pkg-a/types.ts': [
				"import { text } from '#i18n'",
				"import { m } from '#i18n/messages'",
				'type Text = string | ((locale?: string) => string)',
				'const title: (locale?: string) => string = text(m.title)',
				"const nested: Text = text(m['nested.label'])",
				"void title('en')",
				'void nested',
				'// @ts-expect-error interpolated messages cannot be wrapped with text()',
				'text(m.hello)',
				'// @ts-expect-error plain functions are not Paraglide message functions',
				"text(() => 'plain')",
			].join('\n'),
			'pkg-a/exports.js': [
				"import { text } from '#i18n'",
				"import { m } from '#i18n/messages'",
				'export const title = text(m.title)',
				"export const nested = text(m['nested.label'])",
			].join('\n'),
			'pkg-b/package.json': packageManifest,
			[`pkg-b/${PLUXEL_PARAGLIDE_SETTINGS}`]: settings('./messages/{locale}.json', {
				baseLocale: 'en',
				locales: ['en', 'en-GB'],
			}),
			'pkg-b/messages/en.json': JSON.stringify({ color: 'Color' }),
			'pkg-b/messages/en-GB.json': JSON.stringify({ color: 'Colour' }),
			'pkg-b/exports.js': [
				"import { text } from '#i18n'",
				"import { m } from '#i18n/messages'",
				'export const color = text(m.color)',
			].join('\n'),
		})

		const pkgARoot = resolve(fixture.path, 'pkg-a')
		const pkgBRoot = resolve(fixture.path, 'pkg-b')
		await Promise.all([compilePluxelParaglide(pkgARoot), compilePluxelParaglide(pkgBRoot)])

		expect(
			runModule(
				fixture.path,
				`import * as a from './pkg-a/exports.js'
				import * as b from './pkg-b/exports.js'
				import { getLocale as getLocaleA } from './pkg-a/.pluxel/i18n/runtime.js'
				import { getLocale as getLocaleB } from './pkg-b/.pluxel/i18n/runtime.js'
				const results = [
					a.title('zh-CN'),
					a.title('en'),
					a.title('en-GB'),
					a.title(undefined),
					a.title('es-MX'),
					a.nested('en'),
					a.nested('zh-CN'),
					b.color('en-GB'),
					b.color('en'),
					b.color(undefined),
					a.title('en'),
					getLocaleA(),
					getLocaleB(),
					a.title[Symbol.for('pluxel.i18n.textLocales')],
					b.color[Symbol.for('pluxel.i18n.textLocales')],
				]
				console.log(JSON.stringify(results))`,
			),
		).toEqual([
			'删除条目',
			'Remove entry',
			'Remove entry',
			'删除条目',
			'删除条目',
			'Confirm',
			'确认',
			'Colour',
			'Color',
			'Color',
			'Remove entry',
			'zh-CN',
			'en',
			['zh-CN', 'en'],
			['en', 'en-GB'],
		])

		const pkgATypes = typecheckProject({
			cwd: pkgARoot,
			tsconfig: {
				compilerOptions: {
					noEmit: true,
					strict: true,
					skipLibCheck: true,
					module: 'ESNext',
					moduleResolution: 'Bundler',
				},
				files: ['types.ts'],
			},
		})
		expect(pkgATypes.format()).toBe('')
	})

	it.each([
		{ baseLocale: 'zh-CN', locales: ['zh-CN'] },
		{ baseLocale: 'zh-CN', locales: ['zh-CN', 'en-US'] },
		{ baseLocale: 'EN', locales: ['EN', 'zh-CN'] },
	])('rejects settings whose locales %j omit canonical "en"', async ({ baseLocale, locales }) => {
		await using fixture = await createFixture({
			'package.json': packageManifest,
			[PLUXEL_PARAGLIDE_SETTINGS]: settings('./messages/{locale}.json', { baseLocale, locales }),
			'messages/zh-CN.json': JSON.stringify({ hello: '你好' }),
		})
		await expect(compilePluxelParaglide(fixture.path)).rejects.toThrow(
			'Expected locales to include "en"',
		)
		await expect(stat(resolve(fixture.path, PLUXEL_PARAGLIDE_OUTDIR))).rejects.toMatchObject({
			code: 'ENOENT',
		})
	})

	it('rejects catalogs with keys missing from en.json and compiles once completed', async () => {
		await using fixture = await createFixture({
			'package.json': packageManifest,
			[PLUXEL_PARAGLIDE_SETTINGS]: settings('./messages/{locale}.json', {
				baseLocale: 'zh-CN',
				locales: ['zh-CN', 'en'],
			}),
			'messages/en.json': JSON.stringify({ present: 'Present', extra_en_only: 'English only' }),
			'messages/zh-CN.json': JSON.stringify({
				present: '已存在',
				missing_top: '缺失顶层',
				groups: { missing_nested: '缺失嵌套' },
			}),
		})

		await expect(compilePluxelParaglide(fixture.path)).rejects.toThrow(
			'Missing "en" translations for 2 message key(s): groups.missing_nested, missing_top',
		)
		await expect(stat(resolve(fixture.path, PLUXEL_PARAGLIDE_OUTDIR))).rejects.toMatchObject({
			code: 'ENOENT',
		})

		await writeFile(
			resolve(fixture.path, 'messages/en.json'),
			JSON.stringify({
				present: 'Present',
				extra_en_only: 'English only',
				missing_top: 'Top',
				groups: { missing_nested: 'Nested' },
			}),
		)
		const compiled = await compilePluxelParaglide(fixture.path)
		expect(compiled).toBeDefined()
		expect(
			runModule(
				fixture.path,
				`import { text } from '#i18n'
				import { m } from '#i18n/messages'
				console.log(JSON.stringify([
					text(m.missing_top)('en'),
					text(m.missing_top)('zh-CN'),
					text(m['groups.missing_nested'])('en'),
					text(m.extra_en_only)('en'),
				]))`,
			),
		).toEqual(['Top', '缺失顶层', 'Nested', 'English only'])
	})

	it('rejects a catalog when messages/en.json is absent but another locale defines keys', async () => {
		await using fixture = await createFixture({
			'package.json': packageManifest,
			[PLUXEL_PARAGLIDE_SETTINGS]: settings('./messages/{locale}.json', {
				baseLocale: 'zh-CN',
				locales: ['zh-CN', 'en'],
			}),
			'messages/zh-CN.json': JSON.stringify({ only_zh: '仅中文' }),
		})
		await expect(compilePluxelParaglide(fixture.path)).rejects.toThrow(
			'Missing "en" translations for 1 message key(s): only_zh',
		)
	})

	it('tree-shakes unused messages in Rolldown when using text(m.used)', async () => {
		await using fixture = await createFixture({
			'package.json': packageManifest,
			[PLUXEL_PARAGLIDE_SETTINGS]: settings('./messages/{locale}.json', {
				locales: ['en', 'de'],
			}),
			'messages/en.json': JSON.stringify({
				used: 'Remove entry',
				unused_only: 'UNUSED_TEXT_EN',
			}),
			'messages/de.json': JSON.stringify({
				used: 'Eintrag entfernen',
				unused_only: 'UNUSED_TEXT_DE',
			}),
			'entry.ts': [
				"import { text } from '#i18n'",
				"import { m } from '#i18n/messages'",
				'export const title = text(m.used)',
			].join('\n'),
		})
		const bundle = await rolldown({
			input: resolve(fixture.path, 'entry.ts'),
			platform: 'neutral',
			plugins: [i18nRolldownPlugin(fixture.path)],
		})
		try {
			const {
				output: [entry],
			} = await bundle.generate({ format: 'esm', minify: false })
			expect(entry?.code).toContain('Remove entry')
			expect(entry?.code).toContain('Eintrag entfernen')
			expect(entry?.code).not.toMatch(/unused_text|unused_?only|node:async_hooks/i)
			expect(entry?.moduleIds).toContain(
				resolve(fixture.path, PLUXEL_PARAGLIDE_OUTDIR, 'messages/used.js'),
			)
			const mod = await import(
				'data:text/javascript;base64,' + Buffer.from(entry!.code).toString('base64')
			)
			expect(mod.title('en')).toBe('Remove entry')
			expect(mod.title('en-GB')).toBe('Remove entry')
			expect(mod.title[Symbol.for('pluxel.i18n.textIdentity')]).toBe(
				'en\0Remove entry\0de\0Eintrag entfernen',
			)
			expect(mod.title('de')).toBe('Eintrag entfernen')
			expect(mod.title()).toBe('Remove entry')
		} finally {
			await bundle.close()
		}
	})

	it.each([false, true])(
		'bundles individual messages in Rolldown and keeps the locale files usable by Node (minify=%s)',
		async (minify) => {
			await using fixture = await createFixture({
				'package.json': packageManifest,
				[PLUXEL_PARAGLIDE_SETTINGS]: settings('./messages/{locale}.json', {
					locales: ['en', 'de'],
				}),
				'messages/en.json': '{"used":"Hello {name}","unused_only":"UNUSED_MESSAGE_EN"}',
				'messages/de.json': '{"used":"Hallo {name}","unused_only":"UNUSED_MESSAGE_DE"}',
				'entry.ts': `import { resolveLocale } from '#i18n'
				import { m } from '#i18n/messages'
				export const text = (requested?: string) => m.used({ name: 'Plugin' }, { locale: resolveLocale(requested) })`,
			})
			const bundle = await rolldown({
				input: resolve(fixture.path, 'entry.ts'),
				platform: 'neutral',
				plugins: [i18nRolldownPlugin(fixture.path)],
			})
			try {
				const {
					output: [entry],
				} = await bundle.generate({ format: 'esm', minify })
				expect(entry?.code).toContain('Hello')
				expect(entry?.code).toContain('Hallo')
				expect(entry?.code).not.toMatch(/unused_message|unused_?only|node:async_hooks/i)
				expect(entry?.moduleIds).toContain(
					resolve(fixture.path, PLUXEL_PARAGLIDE_OUTDIR, 'messages/used.js'),
				)
				expect(
					runModule(
						fixture.path,
						`import { m } from '#i18n/messages'; console.log(JSON.stringify(m.used({ name: 'Dev' }, { locale: 'de' })))`,
					),
				).toBe('Hallo Dev')
			} finally {
				await bundle.close()
			}
		},
	)
})

describe('ensureParaglideForImport', () => {
	const canonical = JSON.parse(packageManifest).imports
	it.each([
		{ imports: undefined, expected: '<missing>' },
		{ imports: { '#i18n': canonical['#i18n'] }, expected: 'imports["#i18n/messages"]' },
		{ imports: { ...canonical, '#i18n': './bridge.js' }, expected: './bridge.js' },
		{
			imports: { ...canonical, '#i18n/messages': { default: canonical['#i18n/messages'] } },
			expected: '"default"',
		},
		{ imports: { ...canonical, '#i18n/messages': null }, expected: 'found null' },
		{ imports: { ...canonical, '#i18n/*': './custom/*.js' }, expected: 'imports["#i18n/*"]' },
		{
			imports: { ...canonical, '#i18n/runtime': './custom.js' },
			expected: 'imports["#i18n/runtime"]',
		},
	])(
		'rejects $expected and leaves the manifest and cache untouched',
		async ({ imports, expected }) => {
			const manifest = JSON.stringify({ type: 'module', imports })
			await using fixture = await createFixture({
				'package.json': manifest,
				[PLUXEL_PARAGLIDE_SETTINGS]: settings('./messages/{locale}.json', { locales: ['en'] }),
				'messages/en.json': '{"hello":"Hi"}',
				'entry.ts': '',
			})
			const importer = resolve(fixture.path, 'entry.ts')
			await expect(ensureParaglideForImport('#i18n/messages', importer)).rejects.toThrow(expected)
			await expect(compilePluxelParaglide(fixture.path)).rejects.toThrow('pluxel lint --fix')
			expect(await readFile(resolve(fixture.path, 'package.json'), 'utf8')).toBe(manifest)
			await expect(stat(resolve(fixture.path, PLUXEL_PARAGLIDE_OUTDIR))).rejects.toMatchObject({
				code: 'ENOENT',
			})
		},
	)

	it('validates the reserved subpaths and compiler configuration before compilation', async () => {
		await using fixture = await createFixture({
			'package.json': packageManifest,
			[PLUXEL_PARAGLIDE_SETTINGS]: settings('./messages/{locale}.json', { locales: ['en'] }),
			'project.inlang/paraglide.config.mts': 'throw new Error("do not evaluate this file")',
			'entry.ts': '',
		})
		const importer = resolve(fixture.path, 'entry.ts')
		await expect(ensureParaglideForImport('unrelated', importer)).resolves.toBeUndefined()
		await expect(
			ensureParaglideForImport('#i18n/runtime', 'virtual:entry'),
		).resolves.toBeUndefined()
		await expect(ensureParaglideForImport('#i18n/runtime', importer)).rejects.toThrow(
			'Unsupported i18n import',
		)
		await expect(ensureParaglideForImport('#i18n', importer)).rejects.toThrow(
			'paraglide.config.mts',
		)
		await expect(stat(resolve(fixture.path, PLUXEL_PARAGLIDE_OUTDIR))).rejects.toMatchObject({
			code: 'ENOENT',
		})
	})

	it('prepares both standard entries and ignores unrelated manifest changes in the fingerprint', async () => {
		await using fixture = await createFixture({
			'package.json': packageManifest,
			[PLUXEL_PARAGLIDE_SETTINGS]: settings('./messages/{locale}.json', { locales: ['en'] }),
			'messages/en.json': '{"hello":"Hi"}',
			'entry.ts': '',
		})
		const importer = resolve(fixture.path, 'entry.ts')
		const cache = new Map()
		const [first, messages] = await Promise.all([
			ensureParaglideForImport('#i18n', importer, { cache }),
			ensureParaglideForImport('#i18n/messages', importer, { cache }),
		])
		expect(first?.fingerprint).toBeTruthy()
		expect(messages).toBe(first)
		expect(cache.size).toBe(1)
		expect(
			runModule(fixture.path, 'console.log(JSON.stringify(Object.keys(await import("#i18n"))))'),
		).toEqual(['baseLocale', 'isLocale', 'locales', 'resolveLocale', 'text'])
		const file = resolve(fixture.path, 'package.json')
		expect(first?.watchFiles).not.toContain(file)
		expect(first?.matchesSource(file)).toBe(false)
		expect(await readFile(file, 'utf8')).toBe(packageManifest)
		const updated = JSON.stringify({ ...JSON.parse(packageManifest), description: 'Updated' })
		await writeFile(file, updated)
		const rechecked = await ensureParaglideForImport('#i18n', importer)
		expect(rechecked?.fingerprint).toBe(first?.fingerprint)
		expect(await readFile(file, 'utf8')).toBe(updated)
		await fixture.rm('project.inlang')
		await expect(ensureParaglideForImport('#i18n/messages', importer)).rejects.toThrow(
			'settings.json',
		)
	})
})
