import {
	BasePlugin,
	Plugin,
	PluginPart,
	PLUXEL_SPEC,
	type ConfigControl,
	type PluginInit,
} from '@pluxel/core'
import { requirePluginService } from '@pluxel/core/internal'
import { plugin, createHost } from '@pluxel/host'
import { RpcStub, serialize } from 'capnweb'
import { expect, test, vi } from 'vitest'
import { arrayMeta, extractFormFields, formMeta, numberMeta, picklistMeta } from 'valibot-form'
import * as v from 'valibot'
import { managementAccess } from '../../src/management/access'
import { createRuntimeManagementClient } from '../../src/management/client'
import { management } from '@pluxel/services/management'
import { createHostManagementTarget } from '@pluxel/services/management/endpoint'
import { compileConfigPresentationPlan } from '../../src/management/api/presenters/configPresentation'
import { parseConfigPresentationPlan } from '../../src/management/web/validation'

const Connections = v.object({
	connections: v.optional(
		v.array(v.pipe(v.string(), v.minLength(1, 'Connection name must not be empty'))),
		[],
	),
	labels: v.optional(
		v.record(v.string(), v.pipe(v.string(), v.minLength(1, 'Label must not be empty'))),
		{},
	),
})

class ConnectionPart extends PluginPart<ConnectionPair> {
	static readonly [PLUXEL_SPEC] = { config: Connections } as const
	readonly config = this.$use.config(Connections)
	private configControl!: ConfigControl<typeof Connections>
	save(label: string, expectedManagedRevision: string) {
		return this.configControl.patch(
			{ set: { labels: { description: label } } },
			{ expectedManagedRevision },
		)
	}
	override init(init: PluginInit) {
		this.configControl = init.configControl(this.config)
		init.onConfigUpdate(this.config, () => {})
	}
}

@Plugin()
class ConnectionPair extends BasePlugin {
	static readonly [PLUXEL_SPEC] = {
		parts: { east: ConnectionPart, west: ConnectionPart },
	} as const
	readonly east = this.$use.part(ConnectionPart)
	readonly west = this.$use.part(ConnectionPart)
}

test('transports each original Part-only declaration and preserves typed issue paths', async () => {
	await using host = await createHost({
		plugins: [plugin(ConnectionPair)],
		services: [managementAccess(), management()],
		document: 'session',
	})
	await host.start()
	using remote = new RpcStub(createHostManagementTarget(host.ctx))
	const client = createRuntimeManagementClient(remote)

	const owner = ConnectionPair.nodeAddress()
	expect(await client.config.presentation(owner)).toEqual({
		ok: true,
		plan: {
			version: 3,
			sections: ['east', 'west'].map((name) => ({
				path: [name],
				fieldName: 'config',
				fields: extractFormFields(Connections),
			})),
		},
	})
	const validation = await client.config.validate(owner, {
		set: { east: { connections: ['east'] }, west: { connections: [''], labels: { '0': '' } } },
	})
	expect(validation).toMatchObject({
		ok: false,
		code: 'validation_failed',
		errors: {
			_root: {
				west: [
					{ path: ['west', 'connections', 0], message: 'Connection name must not be empty' },
					{ path: ['west', 'labels', '0'], message: 'Label must not be empty' },
				],
			},
		},
	})
	if (validation.ok !== false || validation.code !== 'validation_failed')
		throw new Error('Expected validation errors')
	expect(Object.keys(validation.errors._root!)).toEqual(['west'])
})

test('roundtrips the common field tree and keeps numeric formatting and explicit collection seeds', () => {
	const transform = vi.fn((value: number) => value * 10)
	const schema = v.strictObject({
		role: v.pipe(
			v.picklist(['reader', 'editor']),
			picklistMeta({ labels: { reader: 'Reader', editor: undefined }, searchable: false }),
		),
		price: v.pipe(
			v.number(),
			numberMeta({ format: { style: 'currency', currency: 'TWD', maximumFractionDigits: 0 } }),
			v.transform(transform),
			v.minValue(10),
		),
		choices: v.pipe(v.array(v.nullable(v.string())), arrayMeta({ defaultItem: null })),
		intervals: v.pipe(v.array(v.number()), arrayMeta({ defaultItem: 0 })),
	})
	const fields = extractFormFields(schema)
	const plan = compileConfigPresentationPlan([{ path: [], fieldName: 'config', schema }])
	expect(plan.sections[0]?.fields).toEqual(fields)
	expect(parseConfigPresentationPlan(JSON.parse(JSON.stringify(plan)))).toEqual(plan)
	expect(() => serialize(plan)).not.toThrow()
	expect(fields).toMatchObject([
		{ kind: 'picklist', labels: { reader: 'Reader' }, searchable: false },
		{ kind: 'number', format: { style: 'currency', currency: 'TWD', maximumFractionDigits: 0 } },
		{ kind: 'array', defaultItem: null, item: { nullable: true } },
		{ kind: 'array', defaultItem: 0 },
	])
	expect(fields[1]).not.toHaveProperty('min')
	expect(transform).not.toHaveBeenCalled()
	expect(v.parse(schema, { role: 'reader', price: 1, choices: [], intervals: [] }).price).toBe(10)
})

test('keeps an empty section and shows opaque declarations and seeds as read-only', () => {
	const schema = v.object({
		items: v.pipe(v.array(v.string()), arrayMeta({ defaultItem: () => 'not portable' })),
	})
	const plan = compileConfigPresentationPlan([
		{ path: [], fieldName: 'config', schema: v.strictObject({}) },
		{ path: ['seed'], fieldName: 'config', schema },
		{
			path: ['opaque'],
			fieldName: 'vendorConfig',
			schema: { '~standard': { version: 1, vendor: 'fixture', validate: vi.fn() } },
		},
	])
	expect(plan.sections.map((section) => section.fields.map((field) => field.kind))).toEqual([
		[],
		['unsupported'],
		['unsupported'],
	])
	expect(plan.sections[1]?.fields[0]).toMatchObject({
		name: 'items',
		readOnly: true,
		meta: { readOnly: true },
		reason: expect.stringContaining('defaultItem'),
	})
	expect(plan.sections[2]?.fields[0]).toMatchObject({ name: 'vendorConfig', readOnly: true })
	expect(JSON.stringify(plan)).not.toContain('validate')
})

test('keeps separate occurrences of the same Part isolated across Plugin and RPC writes', async () => {
	await using host = await createHost({
		plugins: [plugin(ConnectionPair, { autoStart: true })],
		services: [managementAccess(), management()],
		document: 'session',
	})
	await host.start()
	const owner = ConnectionPair.nodeAddress()
	const instance = requirePluginService(host.ctx).getInstance(owner) as ConnectionPair
	using remote = new RpcStub(createHostManagementTarget(host.ctx))
	const client = createRuntimeManagementClient(remote)
	const before = await client.config.get(owner)
	if (before.ok === false) throw new Error(before.message)
	const changed = await instance.east.save('east only', before.managedRevision)
	expect(changed).toMatchObject({
		ok: true,
		config: { labels: { description: 'east only' } },
		application: 'applied',
	})
	if (changed.ok === false) throw new Error(changed.message)
	expect(changed.config).not.toHaveProperty('west')
	expect(await client.config.get(owner)).toMatchObject({
		managedInput: { east: { labels: { description: 'east only' } } },
		adoptionSource: 'plugin',
	})
	const remoteChange = await client.config.patch(
		owner,
		{ set: { west: { labels: { description: 'west only' } } } },
		{ expectedManagedRevision: changed.managedRevision },
	)
	expect(remoteChange).toMatchObject({
		ok: true,
		application: 'applied',
		adoptionSource: 'management',
	})
	expect(await instance.east.save('stale', changed.managedRevision)).toMatchObject({
		ok: false,
		code: 'revision_conflict',
	})
	expect(requirePluginService(host.ctx).getInstance(owner)).toBe(instance)
	expect(instance.east.config.labels.description).toBe('east only')
	expect(instance.west.config.labels.description).toBe('west only')
})

test('compiles localized section titles and field metadata by requested locale', () => {
	const LocalizedPartSchema = v.pipe(
		v.object({
			mode: v.pipe(
				v.picklist(['fast', 'safe']),
				formMeta({ title: { 'zh-CN': '运行模式', en: 'Run Mode' } }),
				picklistMeta({
					labels: {
						fast: { 'zh-CN': '快速', en: 'Fast' },
						safe: { 'zh-CN': '安全', en: 'Safe' },
					},
				}),
			),
		}),
		formMeta({
			title: { 'zh-CN': '缓存设置', en: 'Cache Settings' },
			description: { 'zh-CN': '局部缓存参数', en: 'Local cache parameters' },
		}),
	)

	const zhPlan = compileConfigPresentationPlan(
		[{ path: ['cache'], fieldName: 'config', schema: LocalizedPartSchema }],
		{ locale: 'zh-CN' },
	)
	const enPlan = compileConfigPresentationPlan(
		[{ path: ['cache'], fieldName: 'config', schema: LocalizedPartSchema }],
		{ locale: 'en' },
	)

	expect(zhPlan.sections[0]).toMatchObject({
		path: ['cache'],
		title: '缓存设置',
		description: '局部缓存参数',
	})
	expect(zhPlan.sections[0]?.fields[0]).toMatchObject({
		meta: { label: '运行模式' },
		labels: { fast: '快速', safe: '安全' },
	})
	expect(enPlan.sections[0]).toMatchObject({
		path: ['cache'],
		title: 'Cache Settings',
		description: 'Local cache parameters',
	})
	expect(enPlan.sections[0]?.fields[0]).toMatchObject({
		meta: { label: 'Run Mode' },
		labels: { fast: 'Fast', safe: 'Safe' },
	})
})
