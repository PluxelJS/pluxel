import {
	DetachedPluginTargetError,
	isForkablePlugin,
	type HostRuntime,
	type PluginConstructor,
	type PluginRef,
	type PrebuildEntry,
} from '@pluxel/core'
import { Result } from '@pluxel/core/better-result'
import { createCoreContextHost } from '@pluxel/core/host'
import { BasePlugin, createCoreInternalTestHost, Plugin } from '@pluxel/core/internal/test'
import {
	__definePluginRef,
	__setPluginDefinition,
	PLUGIN_LOWERING_ABI_VERSION,
	PluginLoweringError,
} from '@pluxel/core/toolchain'
import { describe, expect, it, vi } from 'vitest'
import {
	compileCommandInput,
	defineCommand,
	resolveText,
	type CommandAnnotations,
	type Text,
} from '../src/index'
import { getTokenizedDoc, singularizeNoun } from '../src/internal/search'
import {
	CommandConfigError,
	CommandSearchCorpusPrebuild,
	CommandSearchPrebuild,
	Commands,
	commands,
	compileCommandSearchCorpus,
	createCommandGateway,
	defineCommandApi,
	defineCommandSpec,
	definePluginCommands,
	extractCommandSearchCorpus,
	mergeCommandSearchCorpora,
	describeCommand,
	precompileManifestSearch,
	precompilePluginCommandsSearch,
	presentCommand,
	type CommandsOptions,
} from '../src/pluxel'
import { Type } from '../src/typebox'

function lowerPlugin(
	Target: PluginConstructor,
	options: {
		readonly id?: string
		readonly packageName?: string
		readonly subpath?: string
		readonly exportName?: string
	} = {},
): PluginConstructor {
	try {
		Target.definitionAddress()
		return Target
	} catch (error) {
		if (!(error instanceof PluginLoweringError) || error.code !== 'plugin_declaration_missing') {
			throw error
		}
	}
	const exportName = options.exportName ?? Target.name
	const entry = options.packageName
		? options.subpath
			? ({
					kind: 'package-subpath',
					packageName: options.packageName,
					subpath: options.subpath,
				} as const)
			: ({
					kind: 'package-root',
					packageName: options.packageName,
				} as const)
		: ({
				kind: 'source-entry',
				sourceSpace: 'app',
				path: `pluxel-test:${options.id ?? Target.name}`,
			} as const)
	__setPluginDefinition(Target, {
		abiVersion: PLUGIN_LOWERING_ABI_VERSION,
		kind: 'plugin',
		definition: { entry, exportName },
		...(isForkablePlugin(Target) ? { forkable: true } : {}),
	})
	return Target
}

function localRef<T extends BasePlugin>(
	Target: PluginConstructor & (new (...args: any[]) => T),
	options?: Parameters<typeof lowerPlugin>[1],
): PluginRef<T> {
	lowerPlugin(Target, options)
	return __definePluginRef<T>({
		abiVersion: PLUGIN_LOWERING_ABI_VERSION,
		definition: Target.definitionAddress(),
	})
}

function createCommandsHost(
	options?: CommandsOptions,
	hostConfig?: {
		readonly runtime?: HostRuntime
		readonly prebuild?: readonly PrebuildEntry[]
	},
) {
	const commandService = commands(options)
	return createCoreInternalTestHost(
		{},
		{
			createRootContext: (config) =>
				createCoreContextHost({
					...config,
					...(hostConfig?.runtime ? { runtime: hostConfig.runtime } : {}),
					...(hostConfig?.prebuild ? { prebuild: hostConfig.prebuild } : {}),
					services: commandService.provides,
					createLifecycleHooks: commandService.lifecycle,
				}).createRoot(),
		},
	)
}

describe('Text resolution, flat metadata, and CommandAnnotations', () => {
	it('resolves static strings and synchronous locale functions while rejecting async, non-string, and throwing resolvers', () => {
		expect(resolveText('Plain English')).toBe('Plain English')
		expect(resolveText('Plain English', 'zh-CN')).toBe('Plain English')

		const localized: Text = (locale) =>
			locale === 'zh-CN' ? '删除术语' : 'Remove glossary entries'
		expect(resolveText(localized, 'en')).toBe('Remove glossary entries')
		expect(resolveText(localized, 'zh-CN')).toBe('删除术语')
		expect(resolveText(localized)).toBe('Remove glossary entries')

		expect(() => resolveText(42 as never)).toThrow(TypeError)
		expect(() => resolveText('ok', 123 as never)).toThrow(TypeError)
		expect(() => resolveText((() => 42) as never)).toThrow(TypeError)
		expect(() => resolveText((async () => 'async text') as never)).toThrow(TypeError)
		expect(() => resolveText((() => Promise.reject(new Error('rejected async'))) as never)).toThrow(
			TypeError,
		)
		expect(() =>
			resolveText(() => {
				throw new Error('boom')
			}),
		).toThrow(/boom/)
	})

	it('normalizes keywords, preserves raw Text on CommandSpec/CommandDef, and exposes present() on compileCommandInput', () => {
		const titleFn = vi.fn((locale?: string) =>
			locale === 'zh-CN' ? '  删除术语  ' : '  Remove terms  ',
		)
		const descFn = vi.fn((locale?: string) =>
			locale === 'zh-CN' ? '按 ID 删除术语。' : 'Delete glossary entries by ID.',
		)

		// compileCommandInput evaluates English eagerly for descriptor and preserves locale presentation.
		const compiled = compileCommandInput({
			name: 'glossary.remove',
			title: titleFn,
			description: descFn,
			keywords: ['  Delete   Term ', 'delete term', 'Remove Override', 'REMOVE   override'],
			input: Type.Object({ id: Type.String() }),
			annotations: { effect: 'destructive', idempotent: true, deprecated: false },
		})

		expect(compiled.descriptor).toMatchObject({
			name: 'glossary.remove',
			title: 'Remove terms',
			description: 'Delete glossary entries by ID.',
			keywords: ['Delete Term', 'Remove Override'],
			annotations: { effect: 'destructive', idempotent: true, deprecated: false },
		})
		expect(compiled.present('en')).toEqual({
			title: 'Remove terms',
			description: 'Delete glossary entries by ID.',
		})
		expect(compiled.present('zh-CN')).toEqual({
			title: '删除术语',
			description: '按 ID 删除术语。',
		})

		// Local defineCommand allows omitting annotations or effect, while still rejecting legacy fields and read+idempotent.
		const localNoEffect = defineCommand({
			name: 'local.echo',
			description: 'Local helper.',
			input: Type.Object({}),
			annotations: { deprecated: true, idempotent: true },
			execute: () => Result.ok('ok'),
		})
		expect(localNoEffect.descriptor.annotations).toEqual({ deprecated: true, idempotent: true })

		const badAnnotations: readonly unknown[] = [
			{ readOnly: true },
			{ destructive: true },
			{ title: 'Legacy' },
			{ tags: ['legacy'] },
			{ effect: 'read', idempotent: true },
			{ effect: 'read', idempotent: false },
			{ effect: 'unknown' },
		]
		for (const annotations of badAnnotations) {
			expect(() =>
				defineCommand({
					name: 'bad.ann',
					description: 'Invalid.',
					input: Type.Object({}),
					annotations: annotations as CommandAnnotations,
					execute: () => Result.ok('ok'),
				}),
			).toThrow(
				expect.objectContaining({ _tag: 'CommandConfigError', details: { field: 'annotations' } }),
			)
		}

		// Keywords reject empty array, blank items, > 32 items, and > 128 chars.
		for (const keywords of [
			[],
			['   '],
			['a'.repeat(129)],
			Array.from({ length: 33 }, (_, i) => `kw${i}`),
		]) {
			expect(() =>
				defineCommand({
					name: 'bad.kw',
					description: 'Invalid keywords.',
					keywords,
					input: Type.Object({}),
					execute: () => Result.ok('ok'),
				}),
			).toThrow(
				expect.objectContaining({ _tag: 'CommandConfigError', details: { field: 'keywords' } }),
			)
		}

		// defineCommandSpec does not evaluate Text functions at declaration time.
		const lazyTitle = vi.fn((locale?: string) => (locale === 'zh-CN' ? '检查' : 'Health check'))
		const lazyDesc = vi.fn((locale?: string) =>
			locale === 'zh-CN' ? '检查服务是否响应。' : 'Check whether the service responds.',
		)
		const spec = defineCommandSpec({
			title: lazyTitle,
			description: lazyDesc,
			keywords: ['  Health   Check ', 'health check', 'Ping'],
			input: Type.Object({}),
			output: Type.String(),
			annotations: { effect: 'read' },
		})
		expect(lazyTitle).not.toHaveBeenCalled()
		expect(lazyDesc).not.toHaveBeenCalled()
		expect(spec.title).toBe(lazyTitle)
		expect(spec.description).toBe(lazyDesc)
		expect(spec.keywords).toEqual(['Health Check', 'Ping'])

		@Plugin()
		class LazyOwner extends BasePlugin {}
		const defs = definePluginCommands(localRef(LazyOwner), { ping: spec })
		expect(defs.ping.title).toBe(lazyTitle)
		expect(defs.ping.description).toBe(lazyDesc)
		expect(lazyTitle).not.toHaveBeenCalled()

		const described = describeCommand(defs.ping)
		expect(described.title).toBe('Health check')
		expect(described.description).toBe('Check whether the service responds.')
		expect(lazyTitle).toHaveBeenCalledWith('en')
		expect(lazyDesc).toHaveBeenCalledWith('en')
	})
})

describe('4-field BM25F retrieval kernel', () => {
	it('implements conservative English noun singularization without verb/derivation conflation', () => {
		expect(singularizeNoun('commands')).toBe('command')
		expect(singularizeNoun('links')).toBe('link')
		expect(singularizeNoun('entries')).toBe('entry')
		expect(singularizeNoun('glossaries')).toBe('glossary')
		expect(singularizeNoun('boxes')).toBe('box')
		expect(singularizeNoun('batches')).toBe('batch')
		expect(singularizeNoun('hashes')).toBe('hash')
		expect(singularizeNoun('buzzes')).toBe('buzz')
		expect(singularizeNoun('ties')).toBe('tie')

		// Excluded suffixes, short words, digits, and non-plural verb/derivation forms
		for (const excluded of [
			'status',
			'class',
			'access',
			'basis',
			'chaos',
			'alias',
			'ids',
			'ops',
			'ies',
			'v2s',
			'reviewed',
			'running',
			'installation',
			'published',
		]) {
			expect(singularizeNoun(excluded)).toBeUndefined()
		}
	})

	it('ranks cross-field BM25F coverage, strips query stopwords, matches plurals and inputSchema parameters, and avoids stemming conflation', async () => {
		@Plugin()
		class BenchPlugin extends BasePlugin {}
		const ref = localRef(BenchPlugin)

		const defs = definePluginCommands(ref, {
			aging: {
				getAging: defineCommandSpec({
					description: 'Aging summary.',
					input: Type.Object({ agingBucket: Type.String() }),
					output: Type.Null(),
					annotations: { effect: 'read' },
				}),
				exportReport: defineCommandSpec({
					description: 'Aging report.',
					input: Type.Object({ fileFormat: Type.String() }),
					output: Type.Null(),
					annotations: { effect: 'read' },
				}),
				exportInvoices: defineCommandSpec({
					description: 'Invoice list.',
					input: Type.Object({ customerId: Type.String() }),
					output: Type.Null(),
					annotations: { effect: 'read' },
				}),
			},
			metrics: {
				summary: defineCommandSpec({
					title: 'Runtime metrics',
					description:
						'Read the command catalog and runtime metrics summary for the current instance.',
					keywords: ['uptime'],
					input: Type.Object({}),
					output: Type.Null(),
					annotations: { effect: 'read' },
				}),
			},
			matcher: {
				resolve: defineCommandSpec({
					title: 'Resolve links and identifiers',
					description: 'Scan text, URLs and technical identifiers with Matcher.',
					keywords: ['link', 'github', 'repo'],
					input: Type.Object({ expandRedirects: Type.Optional(Type.Boolean()) }),
					output: Type.Null(),
					annotations: { effect: 'read' },
				}),
			},
			pkg: {
				prepare: defineCommandSpec({
					title: 'Preview package changes',
					description: 'Review exact plugin packages and affected nodes before publishing.',
					keywords: ['dry run'],
					input: Type.Object({ specs: Type.Array(Type.String()) }),
					output: Type.Null(),
					annotations: { effect: 'read' },
				}),
				confirm: defineCommandSpec({
					title: 'Confirm package plan',
					description: 'Recheck the reviewed Host state and publish the prepared source entries.',
					keywords: ['apply plan'],
					input: Type.Object({ planId: Type.String() }),
					output: Type.Null(),
					annotations: { effect: 'write' },
				}),
				install: defineCommandSpec({
					title: 'Install plugin package',
					description: 'Install plugin packages into the managed dynamic source project.',
					keywords: ['add package'],
					input: Type.Object({ specs: Type.Array(Type.String()) }),
					output: Type.Null(),
					annotations: { effect: 'write' },
				}),
			},
			provenance: {
				check: defineCommandSpec({
					title: 'Check image provenance',
					description: 'Check a base64-encoded image for AI provenance and generation signals.',
					keywords: ['AI detection'],
					input: Type.Object({
						imageBase64: Type.String(),
						bypassCache: Type.Optional(Type.Boolean()),
					}),
					output: Type.Null(),
					annotations: { effect: 'read' },
				}),
			},
		})

		const { catalog } = await createCommandGateway(defineCommandApi(defs), { catalog: true })

		// 1) Cross-field BM25F saturation: "export aging" ranks exportReport ahead of getAging and exportInvoices.
		expect(catalog.search({ query: 'export aging' }).items[0]?.path).toBe('aging.exportReport')

		// 2) Stopword anti-noise: natural-language queries with no domain overlap return 0 hits!
		expect(catalog.search({ query: 'buy a train ticket to Beijing' }).items).toEqual([])
		expect(catalog.search({ query: 'is the server reachable' }).items).toEqual([])
		expect(catalog.search({ query: 'verify authenticity of a picture' }).items).toEqual([])

		// Pure-stopword queries still search without stripping all tokens.
		expect(catalog.search({ query: 'the' }).items.length).toBeGreaterThan(0)

		// 3) Conservative plural singularization recalls "command" from "commands", "link" from "links", and "-sses" plurals.
		expect(singularizeNoun('addresses')).toBe('address')
		expect(singularizeNoun('processes')).toBe('process')
		expect(catalog.search({ query: 'number of published commands' }).items[0]?.path).toBe(
			'metrics.summary',
		)
		expect(catalog.search({ query: 'what links can the parser handle' }).items[0]?.path).toBe(
			'matcher.resolve',
		)

		// 4) No -ed/-ing/-ation conflation: "reviewed" targets confirm, "review" targets prepare;
		//    "installation" does not match "install".
		expect(catalog.search({ query: 'reviewed' }).items.map((item) => item.path)).toEqual([
			'pkg.confirm',
		])
		expect(catalog.search({ query: 'review' }).items.map((item) => item.path)).toEqual([
			'pkg.prepare',
		])
		expect(catalog.search({ query: 'installation' }).items).toEqual([])

		// 5) Parameter-name recall from Field 4 (inputSchema.properties, camelCase split).
		expect(catalog.search({ query: 'planId' }).items[0]?.path).toBe('pkg.confirm')
		expect(catalog.search({ query: 'imageBase64' }).items[0]?.path).toBe('provenance.check')
		expect(catalog.search({ query: 'expandRedirects' }).items[0]?.path).toBe('matcher.resolve')
		expect(catalog.search({ query: 'agingBucket' }).items[0]?.path).toBe('aging.getAging')

		// 6) Exact match (1.0) strictly outranks singularized match (0.85).
		const pluralDefs = definePluginCommands(ref, {
			exact: defineCommandSpec({
				description: 'List models available.',
				input: Type.Object({}),
				output: Type.Null(),
				annotations: { effect: 'read' },
			}),
			singular: defineCommandSpec({
				description: 'List model available.',
				input: Type.Object({}),
				output: Type.Null(),
				annotations: { effect: 'read' },
			}),
		})
		const { catalog: pluralCatalog } = await createCommandGateway(defineCommandApi(pluralDefs), {
			catalog: true,
		})
		expect(pluralCatalog.search({ query: 'models' }).items.map((i) => i.path)).toEqual([
			'exact',
			'singular',
		])
		expect(pluralCatalog.search({ query: 'model' }).items.map((i) => i.path)).toEqual([
			'singular',
			'exact',
		])
	})
})

describe('Dynamic Host commands.search(), commands.present(), and HMR revision tracking', () => {
	it('searches live Host snapshots with source tokens, filter, hasMore, hot add/remove/replace, and WeakMap reuse', async () => {
		await using host = createCommandsHost()
		const directory = host.ctx.service(Commands)

		@Plugin()
		class TranslationsPlugin extends BasePlugin {
			override init() {
				this.ctx.service(Commands).register(translationDefs, {
					glossaryRemove: () => Result.ok({ removed: true }),
					ping: () => Result.ok('translations-pong'),
				})
			}
		}
		const translationsRef = localRef(TranslationsPlugin, {
			packageName: '@chimel/plugin-translations',
			exportName: 'TranslationsPlugin',
		})
		const translationDefs = definePluginCommands(translationsRef, {
			glossaryRemove: defineCommandSpec({
				title: 'Remove glossary entries',
				description: 'Delete one entry by ID or all matching translations of a source term.',
				keywords: ['delete term'],
				input: Type.Object({ sourceTerm: Type.Optional(Type.String()) }),
				output: Type.Object({ removed: Type.Boolean() }),
				annotations: { effect: 'destructive', idempotent: true },
			}),
			ping: defineCommandSpec({
				description: 'Check translation engine health.',
				input: Type.Object({}),
				output: Type.String(),
				annotations: { effect: 'read' },
			}),
		})

		@Plugin()
		class HealthPlugin extends BasePlugin {
			override init() {
				this.ctx.service(Commands).register(healthDefs, {
					ping: () => Result.ok('health-pong'),
				})
			}
		}
		const healthRef = localRef(HealthPlugin, {
			packageName: '@chimel/plugin-health',
			exportName: 'HealthPlugin',
		})
		const healthDefs = definePluginCommands(healthRef, {
			ping: defineCommandSpec({
				title: 'Service health check',
				description: 'Check whether the service responds.',
				input: Type.Object({}),
				output: Type.String(),
				annotations: { effect: 'read' },
			}),
		})

		// Empty directory
		expect(directory.search()).toEqual({ items: [], hasMore: false })
		expect(directory.search({ query: 'ping' })).toEqual({ items: [], hasMore: false })

		// Start TranslationsPlugin
		await host.start(TranslationsPlugin)
		const firstDescriptor = directory
			.snapshot()
			.descriptors.find((d) => d.name === 'glossaryRemove')!
		expect(directory.search({ query: 'delete term' }).items.map((d) => d.name)).toEqual([
			'glossaryRemove',
		])
		expect(directory.search({ query: 'sourceTerm' }).items.map((d) => d.name)).toEqual([
			'glossaryRemove',
		])
		// Dynamic source tokens (from exportName + package tail) find plugin commands.
		expect(directory.search({ query: 'translations ping' }).items[0]?.name).toBe('ping')

		// Capture tokenized doc identity from WeakMap before adding another plugin.
		const cachedDocBefore = getTokenizedDoc({
			key: firstDescriptor,
			lowerPath: 'glossaryremove',
			lastSegment: 'glossaryremove',
			pathSegments: ['glossaryRemove'],
			description: firstDescriptor.description,
			inputSchema: firstDescriptor.inputSchema,
		})

		// Hot add HealthPlugin -> both plugins' `ping` commands coexist and match.
		await host.start(HealthPlugin)
		const sameDescriptorAfter = directory
			.snapshot()
			.descriptors.find((d) => d.name === 'glossaryRemove')!
		expect(sameDescriptorAfter).toBe(firstDescriptor)
		expect(
			getTokenizedDoc({
				key: sameDescriptorAfter,
				lowerPath: 'glossaryremove',
				lastSegment: 'glossaryremove',
				pathSegments: ['glossaryRemove'],
				description: sameDescriptorAfter.description,
				inputSchema: sameDescriptorAfter.inputSchema,
			}),
		).toBe(cachedDocBefore)

		const bothPings = directory.search({ query: 'ping' })
		expect(bothPings.items).toHaveLength(2)
		expect(bothPings.hasMore).toBe(false)
		expect(bothPings.items.map((d) => d.definition.exportName).sort()).toEqual([
			'HealthPlugin',
			'TranslationsPlugin',
		])

		// Filter + limit + hasMore on both empty overview and non-empty query.
		const visitedEmpty: string[] = []
		const overview = directory.search({
			query: '',
			limit: 1,
			filter: (entry) => {
				visitedEmpty.push(`${entry.definition.exportName}.${entry.name}`)
				return entry.annotations.effect === 'read'
			},
		})
		expect(overview.items).toHaveLength(1)
		expect(overview.hasMore).toBe(true)
		// Empty overview stops as soon as limit + 1 (2) items pass the filter.
		expect(visitedEmpty.filter((id) => !id.endsWith('.glossaryRemove'))).toHaveLength(2)

		const readOnlySearch = directory.search({
			query: 'glossaryRemove',
			filter: (entry) => entry.annotations.effect === 'read',
		})
		expect(readOnlySearch).toEqual({ items: [], hasMore: false })

		const filteredPing = directory.search({
			query: 'ping',
			limit: 1,
			filter: (entry) => entry.definition.exportName === 'HealthPlugin',
		})
		expect(filteredPing.items.map((d) => d.definition.exportName)).toEqual(['HealthPlugin'])
		expect(filteredPing.hasMore).toBe(false)

		// Hot remove HealthPlugin -> search reflects removal immediately.
		await host.remove(HealthPlugin).commit()
		const afterRemove = directory.search({ query: 'ping' })
		expect(afterRemove.items.map((d) => d.definition.exportName)).toEqual(['TranslationsPlugin'])
		expect(afterRemove.hasMore).toBe(false)

		// Validation errors on search options.
		expect(() => directory.search({ limit: 0 })).toThrow(TypeError)
		expect(() => directory.search({ limit: 51 })).toThrow(TypeError)
		expect(() => directory.search({ limit: 1.5 })).toThrow(TypeError)
		expect(() => directory.search({ query: 'x'.repeat(257) })).toThrow(TypeError)
		expect(() => directory.search({ filter: 'not-fn' as never })).toThrow(TypeError)
		expect(() => directory.search({ unknownOpt: true } as never)).toThrow(TypeError)
		expect(() => directory.search([] as never)).toThrow(TypeError)
	})

	it('presents localized titles/descriptions via commands.present() and bumps revision on dynamic Text HMR reload', async () => {
		await using host = createCommandsHost()
		const directory = host.ctx.service(Commands)
		const revisions: number[] = []
		const unsubscribe = directory.subscribe((rev) => {
			revisions.push(rev)
		})

		try {
			@Plugin({ displayName: 'LocalizedOwner' })
			class LocalizedV1 extends BasePlugin {
				static readonly forkable = true
				override init() {
					this.ctx.service(Commands).register(defsV1, {
						remove: () => Result.ok(null),
						plain: () => Result.ok(null),
					})
				}
			}
			const refV1 = localRef(LocalizedV1, { id: 'localized-hmr-owner', exportName: 'Localized' })
			const defsV1 = definePluginCommands(refV1, {
				remove: defineCommandSpec({
					title: (locale) => (locale === 'zh-CN' ? '删除术语（旧）' : 'Remove terms'),
					description: (locale) =>
						locale === 'zh-CN' ? '按 ID 删除一条术语（旧）。' : 'Delete one glossary entry by ID.',
					input: Type.Object({}),
					output: Type.Null(),
					annotations: { effect: 'destructive', idempotent: true },
				}),
				plain: defineCommandSpec({
					description: 'Static English description.',
					input: Type.Object({}),
					output: Type.Null(),
					annotations: { effect: 'read' },
				}),
			})

			@Plugin({ displayName: 'LocalizedOwner' })
			class LocalizedV2 extends BasePlugin {
				static readonly forkable = true
				override init() {
					this.ctx.service(Commands).register(defsV2, {
						remove: () => Result.ok(null),
						plain: () => Result.ok(null),
					})
				}
			}
			const refV2 = localRef(LocalizedV2, { id: 'localized-hmr-owner', exportName: 'Localized' })
			const defsV2 = definePluginCommands(refV2, {
				remove: defineCommandSpec({
					// Identical English output, updated Chinese localization!
					title: (locale) => (locale === 'zh-CN' ? '删除术语（新）' : 'Remove terms'),
					description: (locale) =>
						locale === 'zh-CN' ? '按 ID 删除一条术语（新）。' : 'Delete one glossary entry by ID.',
					input: Type.Object({}),
					output: Type.Null(),
					annotations: { effect: 'destructive', idempotent: true },
				}),
				plain: defineCommandSpec({
					description: 'Static English description.',
					input: Type.Object({}),
					output: Type.Null(),
					annotations: { effect: 'read' },
				}),
			})

			await host.start(LocalizedV1)
			await Promise.resolve()
			const snapBefore = directory.snapshot()
			expect(revisions).toEqual([snapBefore.revision])

			// Snapshot descriptors always freeze English strings.
			const removeDesc = snapBefore.descriptors.find((d) => d.name === 'remove')!
			expect(removeDesc.title).toBe('Remove terms')
			expect(removeDesc.description).toBe('Delete one glossary entry by ID.')

			// present() resolves localized text in input order and returns null for missing targets.
			const missingTarget = { definition: LocalizedV1.definitionAddress(), name: 'missing' }
			expect(directory.present([defsV1.remove, missingTarget, defsV1.plain], 'zh-CN')).toEqual([
				{ title: '删除术语（旧）', description: '按 ID 删除一条术语（旧）。' },
				null,
				{ description: 'Static English description.' },
			])
			expect(directory.present([removeDesc], 'en')).toEqual([
				{ title: 'Remove terms', description: 'Delete one glossary entry by ID.' },
			])

			// Detached fork target fails closed.
			const copiedFork = { ...LocalizedV1.fork('east') } as unknown as ReturnType<
				typeof LocalizedV1.fork
			>
			expect(() => directory.present([{ definition: copiedFork, name: 'remove' }], 'en')).toThrow(
				DetachedPluginTargetError,
			)
			expect(() => directory.present('not-array' as never)).toThrow(TypeError)
			expect(() => directory.present([removeDesc], 123 as never)).toThrow(TypeError)

			// HMR replace: identical English descriptor, updated zh-CN dynamic Text -> MUST bump revision and notify subscribers!
			await host.replace(LocalizedV1, LocalizedV2).commit()
			await Promise.resolve()

			const snapAfter = directory.snapshot()
			expect(snapAfter.revision).toBe(snapBefore.revision + 1)
			expect(revisions).toEqual([snapBefore.revision, snapAfter.revision])

			// Dynamic target sees new Chinese text; stale V1 CommandDef returns null!
			expect(presentCommand(defsV2.remove, 'zh-CN')).toEqual({
				title: '删除术语（新）',
				description: '按 ID 删除一条术语（新）。',
			})
			expect(directory.present([removeDesc, defsV1.remove, defsV2.remove], 'zh-CN')).toEqual([
				{ title: '删除术语（新）', description: '按 ID 删除一条术语（新）。' },
				null,
				{ title: '删除术语（新）', description: '按 ID 删除一条术语（新）。' },
			])

			// Search returns the English contract by default and localized text when `locale` is passed, with objective topMatch coverage.
			const hit = directory.search({ query: 'Remove terms' })
			expect(hit.items[0]?.name).toBe('remove')
			expect(hit.topMatch).toEqual({
				exactId: false,
				queryTerms: 2,
				matchedTerms: 2,
				runnerUpTerms: 0,
			})
			expect(directory.search({ query: '' }).topMatch).toBeUndefined()

			// Multi-locale search: `locale: 'zh-CN'` indexes present('zh-CN') so `#i18n` commands are searchable in Chinese!
			expect(directory.search({ query: '删除术语', locale: 'zh-CN' }).items[0]?.name).toBe('remove')
			expect(directory.search({ query: '删除术语' }).items).toEqual([])
		} finally {
			unsubscribe()
		}
	})

	it('avoids cross-word CJK bigram false positives, suppresses spurious HMR revisions via textIdentity, and supports Serverless vs Serverful AOT precompiled search', async () => {
		// 1. Dictionary CJK segmentation prevents cross-word false positives ("每周报警" != "周报")
		await using dictHost = createCommandsHost()
		const dictDir = dictHost.ctx.service(Commands)

		@Plugin()
		class CjkReportPlugin extends BasePlugin {
			override init() {
				this.ctx.service(Commands).register(cjkDefs, {
					weeklyReport: () => Result.ok(null),
					weeklyAlert: () => Result.ok(null),
				})
			}
		}
		const cjkRef = localRef(CjkReportPlugin, { exportName: 'CjkReportPlugin' })
		const cjkDefs = definePluginCommands(cjkRef, {
			weeklyReport: defineCommandSpec({
				description: '导出项目周报数据。',
				input: Type.Object({}),
				output: Type.Null(),
				annotations: { effect: 'read' },
			}),
			weeklyAlert: defineCommandSpec({
				description: '配置每周报警通知。',
				input: Type.Object({}),
				output: Type.Null(),
				annotations: { effect: 'write' },
			}),
		})
		await dictHost.start(CjkReportPlugin)
		// Only `weeklyReport` contains the true dictionary word "周报"; `weeklyAlert` ("每周" + "报警") must NOT match!
		expect(dictDir.search({ query: '周报' }).items.map((d) => d.name)).toEqual(['weeklyReport'])
		// Partial query coverage is reported honestly in topMatch (1 of 2 query terms matched).
		const partialHit = dictDir.search({ query: '导出 账单' })
		expect(partialHit.items.map((d) => d.name)).toEqual(['weeklyReport'])
		expect(partialHit.topMatch).toEqual({
			exactId: false,
			queryTerms: 2,
			matchedTerms: 1,
			runnerUpTerms: 0,
		})

		// 2. #i18n textIdentity prevents spurious HMR revision bumps when translations are unchanged
		const TEXT_IDENTITY = Symbol.for('pluxel.i18n.textIdentity')
		const TEXT_LOCALES = Symbol.for('pluxel.i18n.textLocales')
		const taggedText = (en: string, zh: string): Text => {
			const fn = (locale?: string) => (locale?.toLowerCase().startsWith('zh') ? zh : en)
			Object.defineProperty(fn, TEXT_IDENTITY, { value: `en\0${en}\0zh-CN\0${zh}` })
			Object.defineProperty(fn, TEXT_LOCALES, { value: Object.freeze(['en', 'zh-CN']) })
			return fn
		}

		@Plugin()
		class I18nHmrV1 extends BasePlugin {
			override init() {
				this.ctx.service(Commands).register(hmrDefsV1, { ping: () => Result.ok('v1') })
			}
		}
		const hmrRef1 = localRef(I18nHmrV1, { id: 'i18n-hmr-stable', exportName: 'I18nHmr' })
		const hmrDefsV1 = definePluginCommands(hmrRef1, {
			ping: defineCommandSpec({
				title: taggedText('Ping', '连通性检查'),
				description: taggedText('Check connectivity.', '检查服务连通性。'),
				input: Type.Object({}),
				output: Type.String(),
				annotations: { effect: 'read' },
			}),
		})

		@Plugin()
		class I18nHmrV2SameText extends BasePlugin {
			override init() {
				this.ctx.service(Commands).register(hmrDefsV2, { ping: () => Result.ok('v2') })
			}
		}
		const hmrRef2 = localRef(I18nHmrV2SameText, { id: 'i18n-hmr-stable', exportName: 'I18nHmr' })
		const hmrDefsV2 = definePluginCommands(hmrRef2, {
			ping: defineCommandSpec({
				title: taggedText('Ping', '连通性检查'),
				description: taggedText('Check connectivity.', '检查服务连通性。'),
				input: Type.Object({}),
				output: Type.String(),
				annotations: { effect: 'read' },
			}),
		})

		@Plugin()
		class I18nHmrV3ChangedZh extends BasePlugin {
			override init() {
				this.ctx.service(Commands).register(hmrDefsV3, { ping: () => Result.ok('v3') })
			}
		}
		const hmrRef3 = localRef(I18nHmrV3ChangedZh, { id: 'i18n-hmr-stable', exportName: 'I18nHmr' })
		const hmrDefsV3 = definePluginCommands(hmrRef3, {
			ping: defineCommandSpec({
				title: taggedText('Ping', '服务探活'),
				description: taggedText('Check connectivity.', '检查服务连通性。'),
				input: Type.Object({}),
				output: Type.String(),
				annotations: { effect: 'read' },
			}),
		})

		await dictHost.start(I18nHmrV1)
		const revV1 = dictDir.snapshot().revision
		await dictHost.replace(I18nHmrV1, I18nHmrV2SameText).commit()
		// Identical translations across all locales -> ZERO spurious revision bump!
		expect(dictDir.snapshot().revision).toBe(revV1)
		await dictHost.replace(I18nHmrV2SameText, I18nHmrV3ChangedZh).commit()
		// Changed zh-CN title -> revision bumps immediately and zh-CN search sees new title!
		expect(dictDir.snapshot().revision).toBe(revV1 + 1)
		expect(dictDir.search({ query: '服务探活', locale: 'zh-CN' }).items[0]?.name).toBe('ping')

		// 3. Serverless vs Serverful AOT Precompiled Search Protocol (build-time Jieba -> runtime 0-tokenizer Worker)
		const buildTokenizerCalls: string[] = []
		const customJiebaTokenizer = (text: string): readonly string[] => {
			buildTokenizerCalls.push(text)
			// Simulate Jieba recognizing domain compound words ("小红书", "热力图") as single tokens
			return text
				.replaceAll('小红书', ' 小红书 ')
				.replaceAll('热力图', ' 热力图 ')
				.replaceAll('图文解析', ' 图文 解析 ')
				.replaceAll('群聊统计', ' 群聊 统计 ')
				.trim()
				.split(/\s+/)
				.filter(Boolean)
		}

		@Plugin()
		class MediaMatcherPlugin extends BasePlugin {
			override init() {
				this.ctx.service(Commands).register(mediaDefs, {
					resolve: () => Result.ok('resolved'),
				})
			}
		}
		const mediaRef = localRef(MediaMatcherPlugin, {
			packageName: '@chimel/plugin-media',
			exportName: 'MediaMatcherPlugin',
		})
		const mediaDefs = definePluginCommands(mediaRef, {
			resolve: defineCommandSpec({
				title: taggedText('Resolve social post', '小红书图文解析'),
				description: taggedText('Extract structured post metadata.', '小红书图文解析'),
				input: Type.Object({ url: Type.String() }),
				output: Type.String(),
				annotations: { effect: 'read' },
			}),
		})

		@Plugin()
		class InsightsChartPlugin extends BasePlugin {
			override init() {
				this.ctx.service(Commands).register(chartDefs, {
					heatmap: () => Result.ok('chart'),
				})
			}
		}
		const chartRef = localRef(InsightsChartPlugin, {
			packageName: '@chimel/plugin-charts',
			exportName: 'InsightsChartPlugin',
		})
		const chartDefs = definePluginCommands(chartRef, {
			heatmap: defineCommandSpec({
				title: taggedText('Activity heatmap', '群聊统计热力图'),
				description: taggedText('Render group activity heatmap.', '群聊统计热力图'),
				input: Type.Object({}),
				output: Type.String(),
				annotations: { effect: 'read' },
			}),
		})

		// Build-time AOT precompilation auto-discovers ['en', 'zh-CN'] from #i18n textLocales and produces pure JSON
		const artifactJson = JSON.stringify(
			precompilePluginCommandsSearch([mediaDefs, chartDefs], {
				tokenizer: customJiebaTokenizer,
			}),
		)
		expect(buildTokenizerCalls.length).toBeGreaterThan(0)
		const precompiledSearch = JSON.parse(artifactJson)

		// Runtime Fixed-Catalog Host (e.g. Cloudflare Worker / standalone): NO custom tokenizer installed, 0 runtime document tokenization!
		await using fixedHost = createCommandsHost(undefined, {
			runtime: { target: 'cloudflare', catalog: 'fixed' },
			prebuild: [CommandSearchPrebuild.entry(precompiledSearch)],
		})
		const fixedDir = fixedHost.ctx.service(Commands)
		await fixedHost.start(MediaMatcherPlugin)
		await fixedHost.start(InsightsChartPlugin)

		// Corpus-lexicon longest-match aligns runtime Worker queries with build-time Jieba compound terms!
		const xhsHit = fixedDir.search({ query: '小红书解析', locale: 'zh-CN' })
		expect(xhsHit.items.map((d) => d.name)).toEqual(['resolve'])
		expect(xhsHit.topMatch).toEqual({
			exactId: false,
			queryTerms: 2,
			matchedTerms: 2,
			runnerUpTerms: 0,
		})
		expect(fixedDir.search({ query: 'social post' }).items.map((d) => d.name)).toEqual(['resolve'])

		// Fixed-catalog plugin disable/enable (`remove` / `start`) works cleanly under catalog: 'fixed'
		await fixedHost.remove(InsightsChartPlugin).commit()
		expect(fixedDir.search({ query: '热力图', locale: 'zh-CN' }).items).toEqual([])
		expect(fixedDir.search({ query: '小红书', locale: 'zh-CN' }).items[0]?.name).toBe('resolve')
		await fixedHost.start(InsightsChartPlugin)
		expect(fixedDir.search({ query: '热力图', locale: 'zh-CN' }).items[0]?.name).toBe('heatmap')

		// Querying an un-prebuilt locale (including empty query) or registering an un-prebuilt plugin fails fast on fixed catalog + prebuild
		expect(() => fixedDir.search({ query: 'heatmap', locale: 'fr' })).toThrow(CommandConfigError)
		expect(() => fixedDir.search({ locale: 'fr' })).toThrow(CommandConfigError)

		@Plugin()
		class DynamicCreatorPlugin extends BasePlugin {
			override init() {
				this.ctx.service(Commands).register(dynamicDefs, {
					custom: () => Result.ok('ok'),
				})
			}
		}
		const dynamicRef = localRef(DynamicCreatorPlugin, { exportName: 'DynamicCreatorPlugin' })
		const dynamicDefs = definePluginCommands(dynamicRef, {
			custom: defineCommandSpec({
				description: 'Dynamically compiled creator command.',
				input: Type.Object({}),
				output: Type.String(),
				annotations: { effect: 'read' },
			}),
		})

		await fixedHost.start(DynamicCreatorPlugin)
		expect(() => fixedDir.search({ query: 'creator' })).toThrow(CommandConfigError)
		await fixedHost.remove(DynamicCreatorPlugin).commit()

		// Open-Catalog Hybrid Host (e.g. Node modules / HMR): reuses precompiled artifact for built-ins (0 calls to runtimeTokenizer)
		// and dynamically tokenizes newly loaded plugins on demand!
		const runtimeSpy = vi.fn(customJiebaTokenizer)
		await using openHost = createCommandsHost(
			{ tokenizer: runtimeSpy },
			{
				runtime: { target: 'node', catalog: 'open' },
				prebuild: [CommandSearchPrebuild.entry(precompiledSearch)],
			},
		)
		const openDir = openHost.ctx.service(Commands)
		await openHost.start(MediaMatcherPlugin)
		expect(openDir.search({ query: '小红书', locale: 'zh-CN' }).items[0]?.name).toBe('resolve')
		// Precompiled document ('小红书图文解析') was hydrated with 0 document tokenization; only the user query ('小红书') ran through runtimeSpy!
		expect(runtimeSpy).toHaveBeenCalledExactlyOnceWith('小红书', 'zh-cn')

		await openHost.start(DynamicCreatorPlugin)
		expect(openDir.search({ query: 'creator command' }).items[0]?.name).toBe('custom')

		// Gateway Manifest AOT precompilation also defaults to fixed catalog when precompiled is supplied
		const gatewayBase = await createCommandGateway(
			defineCommandApi({ media: mediaDefs, charts: chartDefs }),
		)
		const manifestPrecompiled = precompileManifestSearch(gatewayBase.manifest)
		const fixedGateway = await createCommandGateway(
			defineCommandApi({ media: mediaDefs, charts: chartDefs }),
			{ catalog: { precompiled: manifestPrecompiled } },
		)
		expect(fixedGateway.catalog.search({ query: 'social post' }).items[0]?.path).toBe(
			'media.resolve',
		)
	})

	it('separates tokenizer-independent CommandSearchCorpus IR across mixed-locale packages before compiling with the app tokenizer', async () => {
		@Plugin()
		class OrdersPlugin extends BasePlugin {
			protected override init() {
				this.ctx.service(Commands).register(ordersCmds, { verify: () => Result.ok(true) })
			}
		}
		const OrdersRef = localRef(OrdersPlugin, { packageName: '@acme/orders' })

		@Plugin()
		class BillingPlugin extends BasePlugin {
			protected override init() {
				this.ctx.service(Commands).register(billingCmds, { refund: () => Result.ok(true) })
			}
		}
		const BillingRef = localRef(BillingPlugin, { packageName: '@acme/billing' })

		const zhOrdersTitle = Object.assign(
			(locale?: string) =>
				locale?.toLowerCase().startsWith('zh') ? '小红书订单核销' : 'Verify order',
			{ [Symbol.for('pluxel.i18n.textLocales')]: Object.freeze(['en', 'zh-CN']) },
		)
		const ordersCmds = definePluginCommands(OrdersRef, {
			verify: defineCommandSpec({
				title: zhOrdersTitle,
				description: 'Verify order receipt.',
				input: Type.Object({ orderId: Type.String() }),
				output: Type.Boolean(),
				annotations: { effect: 'read' },
			}),
		})
		// Second package only has English text (no zh-CN translations)
		const billingCmds = definePluginCommands(BillingRef, {
			refund: defineCommandSpec({
				title: 'Refund payment',
				description: 'Refund a settled payment transaction.',
				input: Type.Object({ paymentId: Type.String() }),
				output: Type.Boolean(),
				annotations: { effect: 'write' },
			}),
		})

		// Stage 1: Each package independently extracts pure JSON corpus IR without any tokenizer
		const corpusA = CommandSearchCorpusPrebuild.parse(
			JSON.parse(JSON.stringify(extractCommandSearchCorpus([ordersCmds]))),
		)
		const corpusB = CommandSearchCorpusPrebuild.parse(
			JSON.parse(JSON.stringify(extractCommandSearchCorpus([billingCmds]))),
		)
		expect(corpusA.entries).toHaveLength(1)
		expect(Object.keys(corpusA.entries[0]!.locales)).toEqual(['en', 'zh-cn'])
		expect(corpusB.entries).toHaveLength(1)
		expect(Object.keys(corpusB.entries[0]!.locales)).toEqual(['en'])

		// Stage 2: App merges corpora and compiles ONCE with app-specific domain tokenizer
		const merged = mergeCommandSearchCorpora([corpusA, corpusB, corpusA])
		expect(merged.entries).toHaveLength(2)

		const appTokenizer = (input: string) =>
			input
				.replaceAll('小红书', ' 小红书 ')
				.replaceAll('核销', ' 核销 ')
				.trim()
				.split(/\s+/)
				.filter(Boolean)

		const compiled = compileCommandSearchCorpus(merged, { tokenizer: appTokenizer })

		await using host = createCommandsHost(undefined, {
			runtime: { target: 'cloudflare', catalog: 'fixed' },
			prebuild: [CommandSearchPrebuild.entry(compiled)],
		})
		await host.start(OrdersPlugin)
		await host.start(BillingPlugin)
		const dir = host.ctx.service(Commands)

		// Searching zh-CN across BOTH packages succeeds on a fixed-catalog Host (English-only package
		// falls back cleanly to its canonical English text in the zh-cn bucket!)
		expect(dir.search({ query: '小红书 核销', locale: 'zh-CN' }).items[0]?.name).toBe('verify')
		expect(dir.search({ query: 'refund payment', locale: 'zh-CN' }).items[0]?.name).toBe('refund')
	})
})
