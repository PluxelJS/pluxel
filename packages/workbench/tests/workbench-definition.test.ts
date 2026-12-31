import { describe, expect, it } from 'vitest'
import {
	BasePlugin,
	definePluginRef,
	parsePluginDefinitionAddress,
	type PluginRef,
} from '@pluxel/core'
import { parseWorkbenchPlacement } from '../src/workbench/entry-options'
import {
	readWorkbenchDefinition,
	readWorkbenchDefinitionIcons,
	readWorkbenchDescriptor,
} from '../src/workbench/definition'
import { __attachWorkbenchIcons } from '../src/workbench/toolchain'
import type { RpcTarget } from 'capnweb'
import { workbench } from '@pluxel/workbench'
import * as v from 'valibot'

interface SettingsApi extends RpcTarget {
	snapshot(): Readonly<{ enabled: boolean }>
}

interface CatalogApi extends RpcTarget {
	list(): readonly string[]
}

const tab = { kind: 'tab' } as const
const testOwner = {
	definitionAddress: () =>
		parsePluginDefinitionAddress({
			entry: { kind: 'package-root', packageName: '@example/definition-test' },
			exportName: 'TestPlugin',
		}),
} as unknown as PluginRef<BasePlugin>
const providerOwner = {
	definitionAddress: () =>
		parsePluginDefinitionAddress({
			entry: { kind: 'package-root', packageName: '@example/provider' },
			exportName: 'ProviderPlugin',
		}),
} as unknown as PluginRef<BasePlugin>
const consumerOwner = {
	definitionAddress: () =>
		parsePluginDefinitionAddress({
			entry: { kind: 'package-root', packageName: '@example/consumer' },
			exportName: 'ConsumerPlugin',
		}),
} as unknown as PluginRef<BasePlugin>

describe('Workbench definitions', () => {
	it('validates source paths, owning modules and options', () => {
		expect(() => workbench.content({ document: '/guide.md', placement: tab })).toThrow(
			'document must be module-relative',
		)
		expect(() => workbench.content({ document: './guide.md?raw', placement: tab })).toThrow(
			'document must not contain',
		)
		expect(() => workbench.content({ document: './guide.txt', placement: tab })).toThrow(
			'document must use the .md extension',
		)
		expect(() =>
			workbench.content({ document: './guide.md', placement: tab, slots: undefined } as never),
		).toThrow('slots must be a plain record')
		expect(() => workbench.attachment({ renderer: '/settings.tsx' })).toThrow(
			'renderer must be module-relative',
		)
		expect(() =>
			workbench.define({
				owner: testOwner,
				moduleUrl: 'relative',
				entries: { picker: workbench.attachment({ renderer: './ui.tsx' }) },
			}),
		).toThrow('moduleUrl must be an absolute URL')
		expect(() =>
			workbench.define({
				owner: class InvalidOwner extends BasePlugin {} as never,
				moduleUrl: import.meta.url,
				entries: { picker: workbench.attachment({ renderer: './ui.tsx' }) },
			}),
		).toThrow('owner must be a PluginRef')
		expect(() =>
			workbench.content({
				document: './guide.md',
				placement: tab,
				legacy: true,
			} as never),
		).toThrow('unsupported option "legacy"')
	})

	it('rejects forged slots and validates action form options', () => {
		const data = workbench.data(v.string())
		const action = workbench.action({ label: 'Refresh' })
		for (const slot of [data, action]) {
			const copy = { ...slot }
			expect(() =>
				workbench.content({ document: './guide.md', placement: tab, slots: { forged: copy } }),
			).toThrow('must be created by workbench.data() or action()')
		}
		expect(() => workbench.action({ label: 'Refresh', form: 'embedded' } as never)).toThrow(
			'form requires an input schema',
		)
		expect(
			workbench.action({
				label: 'Dialog',
				input: v.object({ name: v.string() }),
				form: 'dialog',
			}),
		).toBeDefined()
		expect(() =>
			workbench.action({
				label: 'Invalid',
				input: v.object({ name: v.string() }),
				form: 'modal' as never,
			}),
		).toThrow('form must be "dialog" or "embedded"')
	})

	it('uses the artifact UTF-8 bounds for action text', () => {
		expect(() => workbench.action({ label: '界'.repeat(43) })).toThrow('exceeds 128 UTF-8 bytes')
		expect(() => workbench.action({ label: 'Delete', confirm: '界'.repeat(342) })).toThrow(
			'exceeds 1024 UTF-8 bytes',
		)
	})

	it('binds every source to its definition and rejects rebinding a defined descriptor', () => {
		const entries = {
			settings: workbench.view<SettingsApi>({
				renderer: './settings.tsx',
				placement: { kind: 'tab', label: 'Settings', order: 20 },
			}),
			stateful: workbench.stateView<Readonly<{ ready: boolean }>>({
				renderer: './stateful.tsx',
				placement: tab,
			}),
			guide: workbench.content({ document: './guide.md', placement: tab }),
		}
		const definition = workbench.define({
			owner: testOwner,
			moduleUrl: import.meta.url,
			entries,
		})
		expect(Object.keys(definition)).toEqual(['settings', 'stateful', 'guide'])
		expect(Object.isFrozen(definition)).toBe(true)
		expect(readWorkbenchDefinition(definition).owner).toEqual(testOwner.definitionAddress())
		expect(() => readWorkbenchDefinition(Object.create(definition))).toThrow(
			'invalid Workbench definition',
		)
		expect(readWorkbenchDescriptor(definition.settings)).toMatchObject({
			key: 'settings',
			hasState: false,
			moduleUrl: import.meta.url,
			renderer: './settings.tsx',
		})
		expect(readWorkbenchDescriptor(definition.stateful)).toMatchObject({
			key: 'stateful',
			hasState: true,
			moduleUrl: import.meta.url,
			renderer: './stateful.tsx',
		})
		expect(readWorkbenchDescriptor(definition.guide)).toMatchObject({
			key: 'guide',
			moduleUrl: import.meta.url,
			document: './guide.md',
			placement: { kind: 'tab', order: 0 },
		})
		const other = 'file:///elsewhere/workbench.ts'
		expect(
			readWorkbenchDescriptor(
				workbench.define({ owner: testOwner, moduleUrl: other, entries }).settings,
			).moduleUrl,
		).toBe(other)
		expect(() =>
			workbench.define({
				owner: testOwner,
				moduleUrl: other,
				entries: { settings: definition.settings } as never,
			}),
		).toThrow('already belongs to a Workbench definition')
		expect(() =>
			workbench.define({
				owner: testOwner,
				moduleUrl: other,
				entries: { forged: { ...definition.settings } } as never,
			}),
		).toThrow('invalid entry descriptor')
	})

	it('places a definition-owned Attachment and preserves its exact provider descriptor', () => {
		const raw = workbench.attachment<CatalogApi>({ renderer: './picker.tsx' })
		expect(raw).not.toHaveProperty('place')
		const provider = workbench.define({
			owner: providerOwner,
			moduleUrl: 'file:///provider/definition.ts',
			entries: { picker: raw },
		})
		const consumer = workbench.define({
			owner: consumerOwner,
			moduleUrl: 'file:///consumer/definition.ts',
			entries: {
				fonts: provider.picker.place({ kind: 'tab', label: 'Fonts' }),
			},
		})
		const metadata = readWorkbenchDescriptor(consumer.fonts)
		expect(metadata).toMatchObject({
			kind: 'attachment-placement',
			key: 'fonts',
			moduleUrl: 'file:///consumer/definition.ts',
		})
		if (metadata.kind !== 'attachment-placement') throw new Error('unexpected descriptor')
		expect(metadata.provider).toBe(provider.picker)
		expect(readWorkbenchDescriptor(metadata.provider)).toMatchObject({
			kind: 'attachment',
			key: 'picker',
			moduleUrl: 'file:///provider/definition.ts',
		})
	})

	it('rejects unsafe definition keys and unsupported view options', () => {
		const view = workbench.view({ renderer: './ui.tsx', placement: tab })
		for (const key of ['then', 'constructor', 'prototype', '__proto__']) {
			expect(() =>
				workbench.define({
					owner: testOwner,
					moduleUrl: import.meta.url,
					entries: { [key]: view },
				}),
			).toThrow('invalid entry key')
		}
		expect(() =>
			workbench.define({ owner: testOwner, moduleUrl: import.meta.url, entries: {} }),
		).toThrow('must not be empty')
		expect(() =>
			workbench.view({ renderer: './ui.tsx', placement: tab, legacy: true } as never),
		).toThrow('unsupported option "legacy"')
		void definePluginRef
	})

	it('validates plain placements and snapshots nested groups without freezing caller input', () => {
		const group = { id: 'suite', label: 'Tools' }
		const input = {
			kind: 'route',
			path: '/reports',
			title: 'Report',
			navigation: { label: 'Reports', group },
		} as const
		const placement = parseWorkbenchPlacement(input)
		group.label = 'Changed'
		expect(placement).toMatchObject({
			frame: 'shell',
			order: 0,
			navigation: { group: { label: 'Tools' } },
		})
		expect(() => parseWorkbenchPlacement({ ...input, navigation: false })).toThrow(
			'options must be a plain record',
		)
		expect(() => parseWorkbenchPlacement({ ...input, frame: 'invalid' })).toThrow(
			'frame must be shell or standalone',
		)
		expect(() => parseWorkbenchPlacement({ ...input, path: '/reports/:id' })).toThrow(
			'parameterized routes cannot enter navigation',
		)
		expect(() => parseWorkbenchPlacement({ ...input, path: '/reports/' })).toThrow(
			'path must be canonical',
		)
		expect(parseWorkbenchPlacement({ ...tab, icon: 'radar' })).toMatchObject({ icon: 'radar' })
		expect(() => parseWorkbenchPlacement({ ...tab, icon: 'Radar' })).toThrow(
			'canonical kebab-case Tabler outline icon name',
		)
		expect(() => parseWorkbenchPlacement({ ...tab, icon: 'bad icon' })).toThrow(
			'canonical kebab-case Tabler outline icon name',
		)
		expect(() => parseWorkbenchPlacement({ ...tab, icon: 'heart-filled' })).toThrow(
			'filled variants are not supported',
		)
		expect(() => parseWorkbenchPlacement({ ...tab, icon: 'a'.repeat(65) })).toThrow(
			'canonical kebab-case Tabler outline icon name',
		)
		expect(() =>
			parseWorkbenchPlacement({ ...tab, group: { id: 'invalid group', label: 'Invalid' } }),
		).toThrow('id has an invalid format')
		expect(() => parseWorkbenchPlacement({ ...input, title: 'x'.repeat(257) })).toThrow(
			'title must be non-empty',
		)
		expect(() => parseWorkbenchPlacement({ ...input, path: '/accounts/../admin' })).toThrow(
			'invalid literal route segment',
		)
		expect(() => parseWorkbenchPlacement({ kind: 'panel', region: 'top', label: 'Hints' })).toThrow(
			'region must be left, right, or bottom',
		)
	})

	it('validates tab default placement and enforces at most one default tab per definition', () => {
		expect(parseWorkbenchPlacement({ kind: 'tab', label: 'Accounts', default: true })).toEqual({
			kind: 'tab',
			label: 'Accounts',
			default: true,
			order: 0,
		})
		expect(parseWorkbenchPlacement({ kind: 'tab', label: 'Accounts', default: false })).toEqual({
			kind: 'tab',
			label: 'Accounts',
			order: 0,
		})
		expect(() =>
			parseWorkbenchPlacement({ kind: 'tab', label: 'Accounts', default: 'yes' }),
		).toThrow('default must be a boolean')

		const singleDefault = workbench.define({
			owner: testOwner,
			moduleUrl: import.meta.url,
			entries: {
				accounts: workbench.view<SettingsApi>({
					renderer: './accounts.tsx',
					placement: { kind: 'tab', label: 'Accounts', default: true },
				}),
				extra: workbench.view<CatalogApi>({
					renderer: './extra.tsx',
					placement: { kind: 'tab', label: 'Extra' },
				}),
			},
		})
		expect(readWorkbenchDescriptor(singleDefault.accounts).kind).toBe('view')

		expect(() =>
			workbench.define({
				owner: testOwner,
				moduleUrl: import.meta.url,
				entries: {
					first: workbench.view<SettingsApi>({
						renderer: './first.tsx',
						placement: { kind: 'tab', label: 'First', default: true },
					}),
					second: workbench.view<CatalogApi>({
						renderer: './second.tsx',
						placement: { kind: 'tab', label: 'Second', default: true },
					}),
				},
			}),
		).toThrow('at most one tab may set default: true')
	})

	it('attaches and validates lowered icon glyphs through the internal toolchain channel', () => {
		const radarGlyph = { paths: [{ d: 'M12 12m-9 0a9 9 0 1 0 18 0a9 9 0 1 0 -18 0' }] } as const
		const cpuGlyph = {
			paths: [
				{ d: 'M5 5h14v14h-14z' },
				{ d: 'M9 9h6v6h-6z', fill: 'currentColor' as const, opacity: 0.5 },
			],
		} as const
		const definition = workbench.define({
			owner: testOwner,
			moduleUrl: import.meta.url,
			entries: {
				overview: workbench.view<SettingsApi>({
					renderer: './overview.tsx',
					placement: {
						kind: 'route',
						path: '/radar',
						title: 'Radar',
						icon: 'radar',
						navigation: {
							label: 'Radar',
							group: { id: 'ops', label: 'Operations', icon: 'cpu' },
						},
					},
				}),
			},
		})
		expect(readWorkbenchDefinitionIcons(definition)).toBeUndefined()

		const returned = __attachWorkbenchIcons(definition, { radar: radarGlyph, cpu: cpuGlyph })
		expect(returned).toBe(definition)
		const attached = readWorkbenchDefinitionIcons(definition)
		expect(attached).toEqual({ radar: radarGlyph, cpu: cpuGlyph })
		expect(Object.isFrozen(attached)).toBe(true)

		// Rejects double attachment on the same definition
		expect(() => __attachWorkbenchIcons(definition, { radar: radarGlyph })).toThrow(
			'already been attached',
		)

		// Rejects unreferenced icon keys not declared on this definition
		const other = workbench.define({
			owner: testOwner,
			moduleUrl: import.meta.url,
			entries: {
				onlyRadar: workbench.view<SettingsApi>({
					renderer: './only-radar.tsx',
					placement: { kind: 'tab', label: 'Only Radar', icon: 'radar' },
				}),
			},
		})
		expect(() => __attachWorkbenchIcons(other, { radar: radarGlyph, cpu: cpuGlyph })).toThrow(
			'unreferenced icon "cpu"',
		)

		// Rejects non-definition objects
		expect(() => __attachWorkbenchIcons({} as never, { radar: radarGlyph })).toThrow(
			'invalid Workbench definition',
		)
	})
})
