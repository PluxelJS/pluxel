import { parsePluginDefinitionAddress, parsePluginNodeAddress } from '@pluxel/core'
import {
	parseWorkbenchDeclarationIdentity,
	parseWorkbenchOpenableIdentity,
	type WorkbenchViewDeclarationIdentity,
} from '@pluxel/core/federation'
import { describe, expect, it, vi } from 'vitest'
import { WorkbenchPortableValueError } from '@pluxel/workbench'
import {
	consumeWorkbenchValue,
	openWorkbenchEntry,
	readWorkbenchLayout,
	type WorkbenchLayoutEntry,
	type WorkbenchSessionApi,
	type WorkbenchContentLayoutEntry,
	type WorkbenchUnavailableFederatedLayoutEntry,
} from '@pluxel/workbench/client'
import type { RpcStub } from 'capnweb'

const definition = parsePluginDefinitionAddress({
	entry: { kind: 'package-root', packageName: '@example/settings' },
	exportName: 'SettingsPlugin',
})
const node = parsePluginNodeAddress({ definition, variant: 'default' })
const descriptor = parseWorkbenchDeclarationIdentity({
	kind: 'view',
	owner: definition,
	key: 'settings',
}) as WorkbenchViewDeclarationIdentity

const entry: WorkbenchLayoutEntry = Object.freeze({
	descriptor,
	target: Object.freeze({ node, displayName: 'Settings' }),
	renderer: node,
	definitionRevisions: Object.freeze({ target: 3, renderer: 3 }),
	placement: Object.freeze({ kind: 'tab', label: 'Settings', order: 0 }),
	federatedViewRef: Object.freeze({
		profile: 1,
		producer: 'pluxel_workbench_settings',
		buildRevision: 'build-3',
		manifestUrl: '/__pluxel/runtime/federation/pluxel_workbench_settings/build-3/mf-manifest.json',
		expose: './views/settings',
		descriptor,
	}),
})

const contentDescriptor = parseWorkbenchOpenableIdentity({
	kind: 'content',
	owner: definition,
	key: 'guide',
})
if (contentDescriptor.kind !== 'content') throw new Error('unexpected Content identity')
const contentEntry: WorkbenchContentLayoutEntry = Object.freeze({
	descriptor: contentDescriptor,
	target: Object.freeze({ node, displayName: 'Settings' }),
	definitionRevisions: Object.freeze({ target: 3 }),
	placement: Object.freeze({ kind: 'tab', label: 'Guide', order: 0 }),
	contentRef: Object.freeze({
		profile: 1,
		digest: '1'.repeat(64),
		descriptor: contentDescriptor,
	}),
})

const unavailableEntry: WorkbenchUnavailableFederatedLayoutEntry = Object.freeze({
	descriptor,
	target: Object.freeze({ node, displayName: 'Settings' }),
	renderer: node,
	definitionRevisions: Object.freeze({ target: 3, renderer: 3 }),
	placement: Object.freeze({ kind: 'tab', label: 'Settings', order: 0 }),
	federatedViewUnavailable: Object.freeze({
		reason: 'failed',
		message: 'renderer syntax error',
	}),
})

describe('Workbench opened View client', () => {
	it('reads user-removable initial shortcuts without opening capabilities', async () => {
		const disposeResult = vi.fn()
		const session = {
			layoutDto: vi.fn().mockResolvedValue({
				profile: 1,
				revision: 1,
				target: null,
				entries: [entry],
				initialShortcuts: [{ target: node, entryKey: 'settings' }],
				[Symbol.dispose]: disposeResult,
			}),
		} as unknown as RpcStub<WorkbenchSessionApi>
		const layout = await readWorkbenchLayout(session, { target: null })
		expect(layout.initialShortcuts).toEqual([{ target: node, entryKey: 'settings' }])
		expect(Object.isFrozen(layout.initialShortcuts)).toBe(true)
		expect(Object.isFrozen(layout.initialShortcuts![0])).toBe(true)
		expect(disposeResult).toHaveBeenCalledTimes(1)
	})

	it.each([
		{ initialShortcuts: null },
		{ initialShortcuts: [{ target: node, entryKey: 'settings', pinned: true }] },
		{
			initialShortcuts: [
				{ target: node, entryKey: 'settings' },
				{ target: node, entryKey: 'settings' },
			],
		},
		{
			initialShortcuts: [
				{ target: node, entryKey: 'settings', location: '//outside.example/path' },
			],
		},
		{ initialShortcuts: [{ target: node, entryKey: 'settings', location: '/accounts/a%2Fb' }] },
	])('rejects invalid shortcut DTOs and releases the result %#', async ({ initialShortcuts }) => {
		const disposeResult = vi.fn()
		const session = {
			layoutDto: vi.fn().mockResolvedValue({
				profile: 1,
				revision: 1,
				target: null,
				entries: [],
				initialShortcuts,
				[Symbol.dispose]: disposeResult,
			}),
		} as unknown as RpcStub<WorkbenchSessionApi>
		await expect(readWorkbenchLayout(session, { target: null })).rejects.toThrow('shortcut')
		expect(disposeResult).toHaveBeenCalledTimes(1)
	})

	it.each(['left', 'right', 'bottom'] as const)(
		'reads a %s panel with its exact target owner',
		async (region) => {
			const disposeResult = vi.fn()
			const placement = { kind: 'panel', region, label: 'Plugin tool', order: 2 }
			const session = {
				layoutDto: vi.fn().mockResolvedValue({
					profile: 1,
					revision: 1,
					target: entry.target,
					entries: [
						{ ...entry, placement },
						{ ...contentEntry, placement },
					],
					[Symbol.dispose]: disposeResult,
				}),
			} as unknown as RpcStub<WorkbenchSessionApi>
			const layout = await readWorkbenchLayout(session, { target: node })
			expect(layout.entries).toHaveLength(2)
			for (const item of layout.entries) {
				expect(item.placement).toEqual(placement)
				expect(item.target.node).toEqual(node)
				expect(Object.isFrozen(item.placement)).toBe(true)
			}
			expect(disposeResult).toHaveBeenCalledTimes(1)
		},
	)

	it.each([
		{ kind: 'route', path: '/tool', title: 'Tool', order: 0 },
		{ kind: 'route', path: '/tool', title: 'Tool', order: 0, frame: null },
		{ kind: 'route', path: '/tool/', title: 'Tool', order: 0, frame: 'shell' },
		{ kind: 'tab', label: 'Tool', order: null },
		{
			kind: 'route',
			path: '/tool/:id',
			title: 'Tool',
			navigation: { label: 'Tool' },
			order: 0,
			frame: 'shell',
		},
		{ kind: 'tab', label: 'Tool' },
		{ kind: 'panel', region: 'center', label: 'Tool', order: 0 },
		{ kind: 'panel', region: 'left', order: 0 },
		{ kind: 'panel', region: 'left', label: 'Tool', order: 0, path: '/tool' },
		{ kind: 'panel', region: 'left', label: 'Tool', order: 0, scope: 'global' },
	])('rejects malformed or incomplete placement %# and releases the DTO', async (placement) => {
		const disposeResult = vi.fn()
		const session = {
			layoutDto: vi.fn().mockResolvedValue({
				profile: 1,
				revision: 1,
				target: entry.target,
				entries: [{ ...entry, placement }],
				[Symbol.dispose]: disposeResult,
			}),
		} as unknown as RpcStub<WorkbenchSessionApi>
		await expect(readWorkbenchLayout(session, { target: node })).rejects.toThrow('placement')
		expect(disposeResult).toHaveBeenCalledTimes(1)
	})

	it('owns and validates a capability-free Workbench Content result', async () => {
		const disposeResult = vi.fn()
		const session = {
			openEntry: vi.fn().mockResolvedValue({
				ok: true,
				value: {
					kind: 'content',
					mode: 'static',
					params: {},
					contentRef: contentEntry.contentRef,
					plan: {
						version: 1,
						kind: 'workbench-content',
						document: { version: 1, blocks: [] },
						slots: [],
					},
				},
				[Symbol.dispose]: disposeResult,
			}),
		} as unknown as RpcStub<WorkbenchSessionApi>

		const opened = await openWorkbenchEntry(session, contentEntry, { layoutRevision: 7 })
		expect(opened.ok).toBe(true)
		if (!opened.ok) throw new Error('expected Content success')
		expect(opened.handle.kind).toBe('content')
		expect(opened.handle.plan).toEqual({
			version: 1,
			kind: 'workbench-content',
			document: { version: 1, blocks: [] },
			slots: [],
		})
		expect(Object.isFrozen(opened.handle.plan.document.blocks)).toBe(true)

		opened.handle[Symbol.dispose]()
		opened.handle[Symbol.dispose]()
		expect(disposeResult).toHaveBeenCalledTimes(1)
	})

	it('disposes a Workbench Content result whose artifact tuple does not match layout', async () => {
		const disposeResult = vi.fn()
		const session = {
			openEntry: vi.fn().mockResolvedValue({
				ok: true,
				value: {
					kind: 'content',
					mode: 'static',
					params: {},
					contentRef: { ...contentEntry.contentRef, digest: '2'.repeat(64) },
					plan: {
						version: 1,
						kind: 'workbench-content',
						document: { version: 1, blocks: [] },
						slots: [],
					},
				},
				[Symbol.dispose]: disposeResult,
			}),
		} as unknown as RpcStub<WorkbenchSessionApi>

		await expect(openWorkbenchEntry(session, contentEntry, { layoutRevision: 7 })).rejects.toThrow(
			'Workbench Content tuple',
		)
		expect(disposeResult).toHaveBeenCalledTimes(1)
	})

	it('rejects variant-crossing fields in an interactive Content presentation', async () => {
		const disposeResult = vi.fn()
		const session = {
			openEntry: vi.fn().mockResolvedValue({
				ok: true,
				value: {
					kind: 'content',
					mode: 'interactive',
					params: {},
					contentRef: contentEntry.contentRef,
					plan: {
						version: 1,
						kind: 'workbench-content',
						document: {
							version: 1,
							blocks: [{ type: 'slot', key: 'refresh' }],
						},
						slots: [
							{
								kind: 'action',
								key: 'refresh',
								display: 'block',
								label: 'Refresh',
								input: 'none',
							},
						],
					},
					presentation: {
						slots: [
							{
								kind: 'action',
								key: 'refresh',
								label: 'Refresh',
								input: 'none',
								field: {},
							},
						],
					},
					root: { [Symbol.dispose]() {} },
				},
				[Symbol.dispose]: disposeResult,
			}),
		} as unknown as RpcStub<WorkbenchSessionApi>

		await expect(openWorkbenchEntry(session, contentEntry, { layoutRevision: 7 })).rejects.toThrow(
			'unsupported field field',
		)
		expect(disposeResult).toHaveBeenCalledTimes(1)
	})

	it('owns only the successful top-level Cap’n Web result', async () => {
		const disposeResult = vi.fn()
		const disposeApi = vi.fn()
		const result = {
			ok: true,
			value: {
				kind: 'local',
				api: { [Symbol.dispose]: disposeApi },
				params: {},
				federatedViewRef: entry.federatedViewRef,
			},
			[Symbol.dispose]: disposeResult,
		}
		const session = {
			openEntry: vi.fn().mockResolvedValue(result),
		} as unknown as RpcStub<WorkbenchSessionApi>

		const opened = await openWorkbenchEntry(session, entry, { layoutRevision: 7 })
		expect(opened.ok).toBe(true)
		if (!opened.ok) throw new Error('expected success')
		expect(opened.handle.active).toBe(true)
		expect(disposeResult).not.toHaveBeenCalled()

		opened.handle[Symbol.dispose]()
		opened.handle[Symbol.dispose]()
		expect(disposeResult).toHaveBeenCalledTimes(1)
		expect(disposeApi).not.toHaveBeenCalled()
	})

	it('disposes malformed or tuple-mismatched raw results before rejecting', async () => {
		const disposeResult = vi.fn()
		const wrongDescriptor = parseWorkbenchDeclarationIdentity({
			kind: 'view',
			owner: definition,
			key: 'other',
		})
		const session = {
			openEntry: vi.fn().mockResolvedValue({
				ok: true,
				value: {
					kind: 'local',
					api: { [Symbol.dispose]() {} },
					params: {},
					federatedViewRef: { ...entry.federatedViewRef, descriptor: wrongDescriptor },
				},
				[Symbol.dispose]: disposeResult,
			}),
		} as unknown as RpcStub<WorkbenchSessionApi>

		await expect(openWorkbenchEntry(session, entry, { layoutRevision: 7 })).rejects.toThrow(
			'federation tuple',
		)
		expect(disposeResult).toHaveBeenCalledTimes(1)
	})

	it('returns a closed failure with its safe diagnostic id and no retained result', async () => {
		const disposeResult = vi.fn()
		const diagnosticId = '01234567-89ab-4cde-8f01-23456789abcd'
		const session = {
			openEntry: vi.fn().mockResolvedValue({
				ok: false,
				code: 'factory_failed',
				diagnosticId,
				[Symbol.dispose]: disposeResult,
			}),
		} as unknown as RpcStub<WorkbenchSessionApi>

		await expect(openWorkbenchEntry(session, entry, { layoutRevision: 7 })).resolves.toEqual({
			ok: false,
			code: 'factory_failed',
			diagnosticId,
		})
		expect(disposeResult).toHaveBeenCalledTimes(1)
	})

	it('validates layout icon names, glyph budgets, path whitelist, and referenced-key invariants', async () => {
		const validGlyph = {
			paths: [
				{ d: 'M12 3l8 4v6c0 5-3.5 8-8 9c-4.5-1-8-4-8-9v-6z' },
				{ d: 'M11 11a1 1 0 1 0 2 0', fill: 'currentColor', stroke: 'none', opacity: 0.5 },
			],
		}
		const disposeOk = vi.fn()
		const okSession = {
			layoutDto: vi.fn().mockResolvedValue({
				profile: 1,
				revision: 1,
				target: null,
				entries: [
					{
						...entry,
						placement: {
							...entry.placement,
							icon: 'radar',
							group: { id: 'ops', label: 'Ops', icon: 'cpu' },
						},
					},
				],
				icons: {
					radar: validGlyph,
					cpu: { paths: [{ d: 'M5 5h14v14h-14z' }] },
				},
				[Symbol.dispose]: disposeOk,
			}),
		} as unknown as RpcStub<WorkbenchSessionApi>

		const parsed = await readWorkbenchLayout(okSession, { target: null })
		expect(parsed.icons).toEqual({
			radar: validGlyph,
			cpu: { paths: [{ d: 'M5 5h14v14h-14z' }] },
		})
		expect(Object.isFrozen(parsed.icons)).toBe(true)
		expect(disposeOk).toHaveBeenCalledTimes(1)

		const invalidCases: Array<{ label: string; layout: Record<string, unknown>; error: string }> = [
			{
				label: 'filled suffix in placement.icon',
				layout: {
					entries: [{ ...entry, placement: { ...entry.placement, icon: 'radar-filled' } }],
				},
				error: 'filled variants are not supported',
			},
			{
				label: 'non-kebab icon name in placement.icon',
				layout: {
					entries: [{ ...entry, placement: { ...entry.placement, icon: 'Remote_Icon' } }],
				},
				error: 'canonical kebab-case Tabler outline icon name',
			},
			{
				label: 'unreferenced extra icon key in layout.icons',
				layout: {
					entries: [{ ...entry, placement: { ...entry.placement, icon: 'radar' } }],
					icons: {
						radar: validGlyph,
						cpu: { paths: [{ d: 'M5 5h14v14h-14z' }] },
					},
				},
				error: 'unreferenced icon "cpu"',
			},
			{
				label: 'empty paths array',
				layout: {
					entries: [{ ...entry, placement: { ...entry.placement, icon: 'radar' } }],
					icons: { radar: { paths: [] } },
				},
				error: 'must not be empty',
			},
			{
				label: 'too many paths (> 32)',
				layout: {
					entries: [{ ...entry, placement: { ...entry.placement, icon: 'radar' } }],
					icons: {
						radar: { paths: Array.from({ length: 33 }, () => ({ d: 'M0 0h1' })) },
					},
				},
				error: 'maximum of 32 paths',
			},
			{
				label: 'disallowed characters in path d',
				layout: {
					entries: [{ ...entry, placement: { ...entry.placement, icon: 'radar' } }],
					icons: { radar: { paths: [{ d: 'M0 0" onclick="alert(1)' }] } },
				},
				error: 'valid bounded SVG path string',
			},
			{
				label: 'disallowed fill color',
				layout: {
					entries: [{ ...entry, placement: { ...entry.placement, icon: 'radar' } }],
					icons: { radar: { paths: [{ d: 'M0 0h1', fill: '#ff0000' }] } },
				},
				error: 'fill must be "currentColor"',
			},
			{
				label: 'disallowed stroke value',
				layout: {
					entries: [{ ...entry, placement: { ...entry.placement, icon: 'radar' } }],
					icons: { radar: { paths: [{ d: 'M0 0h1', stroke: 'red' }] } },
				},
				error: 'stroke must be "none"',
			},
			{
				label: 'out-of-range opacity',
				layout: {
					entries: [{ ...entry, placement: { ...entry.placement, icon: 'radar' } }],
					icons: { radar: { paths: [{ d: 'M0 0h1', opacity: 0 }] } },
				},
				error: 'opacity must be a finite number in (0, 1]',
			},
			{
				label: 'unsupported attribute on path',
				layout: {
					entries: [{ ...entry, placement: { ...entry.placement, icon: 'radar' } }],
					icons: { radar: { paths: [{ d: 'M0 0h1', strokeWidth: 4 }] } },
				},
				error: 'unsupported field "strokeWidth"',
			},
			{
				label: 'oversized glyph (> 4096 bytes)',
				layout: {
					entries: [{ ...entry, placement: { ...entry.placement, icon: 'radar' } }],
					icons: {
						radar: {
							paths: [{ d: `M0 0 ${'L1 1 '.repeat(600)}` }, { d: `M0 0 ${'L2 2 '.repeat(600)}` }],
						},
					},
				},
				error: 'maximum size of 4096 bytes',
			},
			{
				label: 'custom viewBox field is rejected',
				layout: {
					entries: [{ ...entry, placement: { ...entry.placement, icon: 'radar' } }],
					icons: { radar: { viewBox: '0 0 32 32', paths: [{ d: 'M0 0h1' }] } },
				},
				error: 'unsupported field "viewBox"',
			},
		]

		for (const testCase of invalidCases) {
			const disposeResult = vi.fn()
			const session = {
				layoutDto: vi.fn().mockResolvedValue({
					profile: 1,
					revision: 1,
					target: null,
					...testCase.layout,
					[Symbol.dispose]: disposeResult,
				}),
			} as unknown as RpcStub<WorkbenchSessionApi>

			await expect(readWorkbenchLayout(session, { target: null })).rejects.toThrow(testCase.error)
			expect(disposeResult).toHaveBeenCalledTimes(1)
		}
	})

	it('accepts unavailable federated layout entries and does not open them', async () => {
		const disposeResult = vi.fn()
		const session = {
			layoutDto: vi.fn().mockResolvedValue({
				profile: 1,
				revision: 1,
				target: null,
				entries: [unavailableEntry],
				[Symbol.dispose]: disposeResult,
			}),
			openEntry: vi.fn(),
		} as unknown as RpcStub<WorkbenchSessionApi>

		const layout = await readWorkbenchLayout(session, { target: null })
		expect(layout.entries[0]).toMatchObject({
			federatedViewUnavailable: {
				reason: 'failed',
				message: 'renderer syntax error',
			},
		})
		await expect(
			openWorkbenchEntry(session, layout.entries[0]!, { layoutRevision: 1 }),
		).resolves.toEqual({ ok: false, code: 'target_unavailable' })
		expect(session.openEntry).not.toHaveBeenCalled()
		expect(disposeResult).toHaveBeenCalledTimes(1)
	})

	it('rejects federated layout entries with ambiguous availability', async () => {
		const disposeResult = vi.fn()
		const session = {
			layoutDto: vi.fn().mockResolvedValue({
				profile: 1,
				revision: 1,
				target: null,
				entries: [
					{
						...entry,
						federatedViewUnavailable: { reason: 'building' },
					},
				],
				[Symbol.dispose]: disposeResult,
			}),
		} as unknown as RpcStub<WorkbenchSessionApi>

		await expect(readWorkbenchLayout(session, { target: null })).rejects.toThrow(
			'exactly one federated View availability field',
		)
		expect(disposeResult).toHaveBeenCalledTimes(1)
	})
})

describe('remote value owner', () => {
	it('rejects accessors without invoking them, including then before consumption', () => {
		for (const key of ['then', 'secret']) {
			const getter = vi.fn(() => 'private')
			const dispose = vi.fn()
			const input = Object.defineProperties(
				{},
				{
					[key]: { get: getter, enumerable: true },
					[Symbol.dispose]: { value: dispose, configurable: true },
				},
			)
			expect(() => consumeWorkbenchValue(input)).toThrowError(
				expect.objectContaining({ code: 'workbench_non_portable_value' }),
			)
			expect(getter).not.toHaveBeenCalled()
			expect(dispose).toHaveBeenCalledOnce()
		}
	})

	it('validates the whole tree before freezing and rejects hidden data and sparse arrays', () => {
		const nested = { value: 1 }
		const input: { nested: typeof nested; invalid: undefined } = { nested, invalid: undefined }
		expect(() => consumeWorkbenchValue(input)).toThrowError(WorkbenchPortableValueError)
		expect(Object.isFrozen(nested)).toBe(false)
		const sparse: unknown[] = []
		sparse.length = 2
		for (const value of [sparse, Object.defineProperty({}, 'hidden', { value: 1 })]) {
			expect(() => consumeWorkbenchValue(value)).toThrowError(WorkbenchPortableValueError)
		}
	})

	it('releases but rejects a result whose transport metadata cannot be removed', () => {
		const dispose = vi.fn()
		const input = Object.defineProperty({ value: 1 }, Symbol.dispose, { value: dispose })
		expect(() => consumeWorkbenchValue(input)).toThrowError(
			expect.objectContaining({ code: 'workbench_non_portable_value' }),
		)
		expect(dispose).toHaveBeenCalledOnce()
	})

	it('consumes, validates, and releases a transport-owned portable value', () => {
		const dispose = vi.fn()
		const input: { nested: Readonly<{ value: string }> } = Object.assign(Object.create(null), {
			nested: Object.assign(Object.create(null), { value: 'safe' }),
		})
		Object.defineProperty(input, Symbol.dispose, { configurable: true, value: dispose })

		const detached = consumeWorkbenchValue(input, 'test Workbench DTO')

		expect(detached).toEqual({ nested: { value: 'safe' } })
		expect(detached).toBe(input)
		expect(detached.nested).toBe(input.nested)
		expect(Object.getPrototypeOf(detached)).toBe(null)
		expect(Object.getPrototypeOf(detached.nested)).toBe(null)
		expect(Object.isFrozen(detached)).toBe(true)
		expect(Object.isFrozen(detached.nested)).toBe(true)
		expect(Object.getOwnPropertySymbols(detached)).toEqual([])
		expect(dispose).toHaveBeenCalledOnce()
	})

	it('awaits a PromiseLike before detaching and releasing its resolved result', async () => {
		const dispose = vi.fn()
		const input = Object.defineProperty({ nested: { value: 'safe' } }, Symbol.dispose, {
			configurable: true,
			value: dispose,
		})

		const detached = consumeWorkbenchValue(Promise.resolve(input))
		await expect(detached).resolves.toEqual({ nested: { value: 'safe' } })
		expect(dispose).toHaveBeenCalledOnce()
	})

	it('never invokes a nested disposer while releasing the transport-owned top level', () => {
		const disposeTopLevel = vi.fn()
		const disposeNested = vi.fn()
		const nested = Object.defineProperty({ value: 'unsafe' }, Symbol.dispose, {
			configurable: true,
			value: disposeNested,
		})
		const input = Object.defineProperty({ nested }, Symbol.dispose, {
			configurable: true,
			value: disposeTopLevel,
		})

		expect(() => consumeWorkbenchValue(input)).toThrowError(
			expect.objectContaining({ code: 'workbench_non_portable_value' }),
		)
		expect(disposeTopLevel).toHaveBeenCalledOnce()
		expect(disposeNested).not.toHaveBeenCalled()
	})

	it('reports a disposer failure with its stable code and cause', () => {
		const cleanupFailure = new Error('socket cleanup failed')
		const dispose = vi.fn(() => {
			throw cleanupFailure
		})
		const input = Object.defineProperty({ value: 'safe' }, Symbol.dispose, {
			configurable: true,
			value: dispose,
		})

		let error: unknown
		try {
			consumeWorkbenchValue(input)
		} catch (caught) {
			error = caught
		}
		expect(error).toBeInstanceOf(WorkbenchPortableValueError)
		expect(error).toMatchObject({
			code: 'workbench_transport_dispose_failed',
			cause: cleanupFailure,
		})
		expect(dispose).toHaveBeenCalledOnce()
	})

	it('preserves the portable error code when validation and cleanup both fail', () => {
		const cleanupFailure = new Error('socket cleanup failed')
		const dispose = vi.fn(() => {
			throw cleanupFailure
		})
		const input = Object.defineProperty({ credential: undefined }, Symbol.dispose, {
			configurable: true,
			value: dispose,
		})

		let error: unknown
		try {
			consumeWorkbenchValue(input, 'settings payload')
		} catch (caught) {
			error = caught
		}
		expect(error).toMatchObject({
			code: 'workbench_non_portable_value',
			cause: cleanupFailure,
		})
		expect((error as Error).message).toContain('settings payload')
		expect((error as Error).message).not.toContain('credential')
		expect(dispose).toHaveBeenCalledOnce()
	})

	it('uses distinct stable codes for depth and size limits', () => {
		let tooDeep: Record<string, unknown> = {}
		for (let depth = 0; depth < 66; depth += 1) tooDeep = { nested: tooDeep }

		expect(() => consumeWorkbenchValue(tooDeep)).toThrowError(
			expect.objectContaining({ code: 'workbench_portable_value_too_deep' }),
		)
		expect(() => consumeWorkbenchValue(Array.from({ length: 10_001 }, () => 0))).toThrowError(
			expect.objectContaining({ code: 'workbench_portable_value_too_large' }),
		)
	})
})
