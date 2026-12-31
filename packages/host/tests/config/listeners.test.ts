import { BasePlugin, Plugin, PluginPart, type ConfigControl, type PluginInit } from '@pluxel/core'
import {
	notifyRunningPluginConfigUpdate,
	requireConfigService,
	requirePluginService,
} from '@pluxel/core/internal'
import * as v from 'valibot'
import { expect, it, vi } from 'vitest'
import { plugin, createHost } from '../../src/index'

const target = v.object({ target: v.optional(v.string(), 'initial') })
const changes: string[] = []
let validations = 0

class DeliverySettings extends PluginPart<Pipeline> {
	declare static readonly $spec: typeof target
	readonly config = this.$use.config(target)

	init(init: PluginInit) {
		init.onConfigUpdate(this.config, ({ applied, desired }) => {
			changes.push(`delivery ${applied.target} -> ${desired.target}`)
		})
	}
}

const route = v.object({
	route: v.optional(
		v.pipe(
			v.string(),
			v.trim(),
			v.transform((value) => {
				validations++
				return value
			}),
		),
		'initial',
	),
})

@Plugin()
class Pipeline extends BasePlugin {
	declare static readonly $spec: {
		readonly config: typeof route
		readonly parts: { readonly delivery: typeof DeliverySettings }
	}
	readonly delivery = this.$use.part(DeliverySettings)
	readonly config = this.$use.config(route)

	init(init: PluginInit) {
		init.onConfigUpdate(this.config, ({ applied, desired }) => {
			changes.push(`pipeline ${applied.route} -> ${desired.route}`)
			if (desired.route === 'offline') throw new Error('routing is unavailable')
		})
	}
}

it('notifies the part before the owner and retries from the last confirmed configuration', async () => {
	await using host = await createHost({ plugins: [plugin(Pipeline, { autoStart: true })] })
	await host.start()
	const node = Pipeline.nodeAddress()
	const before = await host.config.get(node)
	if (before.ok === false) throw new Error(before.message)
	changes.length = 0
	validations = 0
	const failed = await host.config.patch(node, {
		set: { route: 'offline', delivery: { target: 'edge' } },
	})
	expect(failed).toMatchObject({
		application: 'saved-not-applied',
		appliedRevision: before.appliedRevision,
		applyFailure: { code: 'listener_failed' },
	})
	expect(validations).toBe(1)
	const instance = requirePluginService(host.ctx).getInstance(node) as Pipeline
	expect(instance.config.route).toBe('initial')
	expect(instance.delivery.config.target).toBe('initial')
	const accepted = await host.config.patch(node, { set: { route: 'online' } })
	expect(accepted).toMatchObject({ ok: true, application: 'applied' })
	expect(changes).toEqual([
		'delivery initial -> edge',
		'pipeline initial -> offline',
		'delivery initial -> edge',
		'pipeline initial -> online',
	])
	expect([instance.config.route, instance.delivery.config.target]).toEqual(['online', 'edge'])
	changes.length = 0
	expect(await host.config.patch(node, { set: { route: ' online ' } })).toMatchObject({
		ok: true,
		application: 'applied',
		managedInput: { route: ' online ' },
	})
	expect(changes).toEqual([])
})

class StaticEndpoint extends PluginPart<StaticPipeline> {
	declare static readonly $spec: typeof target
	readonly config = this.$use.config(target)
}

let ownerNotifications = 0

@Plugin()
class StaticPipeline extends BasePlugin {
	declare static readonly $spec: {
		readonly config: typeof target
		readonly parts: { readonly endpoint: typeof StaticEndpoint }
	}
	readonly endpoint = this.$use.part(StaticEndpoint)
	readonly config = this.$use.config(target)

	init(init: PluginInit) {
		init.onConfigUpdate(this.config, () => {
			ownerNotifications++
		})
	}
}

it('checks all changed declarations for listeners before notifying any of them', async () => {
	await using host = await createHost({ plugins: [plugin(StaticPipeline, { autoStart: true })] })
	await host.start()
	const node = StaticPipeline.nodeAddress()
	const output = await host.config.patch(node, {
		set: { target: 'root', endpoint: { target: 'child' } },
	})
	expect(output).toMatchObject({
		ok: true,
		application: 'saved-not-applied',
		applyFailure: { code: 'listener_not_registered' },
	})
	expect(ownerNotifications).toBe(0)
})

const offered = Promise.withResolvers<Readonly<v.InferOutput<typeof target>>>()
const inspected = Promise.withResolvers<void>()

@Plugin()
class Sender extends BasePlugin {
	declare static readonly $spec: typeof target
	readonly config = this.$use.config(target)

	async init(init: PluginInit) {
		offered.resolve(this.config)
		await inspected.promise
		init.onConfigUpdate(this.config, () => {})
	}
}

@Plugin()
class Receiver extends BasePlugin {
	declare static readonly $spec: typeof target
	readonly config = this.$use.config(target)
	private lateRegister: (() => void) | undefined

	async init(init: PluginInit) {
		this.lateRegister = () => {
			init.onConfigUpdate(this.config, () => {})
		}
		try {
			const foreign = await offered.promise
			expect(() => init.onConfigUpdate(foreign as never, () => {})).toThrow(
				/another Plugin\/Part owner/i,
			)
			expect(() => init.onConfigUpdate({ ...this.config } as never, () => {})).toThrow(
				/injected config field/i,
			)
			this.registerListener()
			expect(() => this.registerListener()).toThrow(/already registered/i)
		} finally {
			inspected.resolve()
		}
	}

	registerListener() {
		this.lateRegister?.()
	}
}

it('binds listener registration to the exact config field and its own init window', async () => {
	await using host = await createHost({
		plugins: [plugin(Sender, { autoStart: true }), plugin(Receiver, { autoStart: true })],
		policy: { startConcurrency: 2 },
	})
	const started = await host.start()
	expect(started).toMatchObject({ core: { summary: { lifecycleReport: { issues: [] } } } })
	const receiver = requirePluginService(host.ctx).getInstance(Receiver.nodeAddress()) as Receiver
	expect(() => receiver.registerListener()).toThrow(/only available during the owner init/i)
})

const admitted = Promise.withResolvers<AbortSignal>()

@Plugin()
class Stream extends BasePlugin {
	declare static readonly $spec: typeof target
	readonly config = this.$use.config(target)

	init(init: PluginInit) {
		init.onConfigUpdate(this.config, async ({ signal }) => {
			await new Promise<void>((resolve) => {
				signal.addEventListener('abort', () => resolve(), { once: true })
				admitted.resolve(signal)
			})
		})
	}
}

it('discards an update acknowledgement when its listener’s generation has been withdrawn', async () => {
	await using host = await createHost({ plugins: [plugin(Stream, { autoStart: true })] })
	await host.start()
	const node = Stream.nodeAddress()
	const registry = requirePluginService(host.ctx)
	const config = requireConfigService(host.ctx)
	const old = registry.getInstance(node)
	// Adjacent Host config edits are serialized. Exercise the notification already admitted by Core.
	const notifying = notifyRunningPluginConfigUpdate(
		registry,
		node,
		{ target: 'discard' },
		config.getConfigRevision(node),
	)
	const signal = await admitted.promise
	const restarting = host.restartNode(node)
	await expect(notifying).resolves.toEqual({ status: 'generation_changed' })
	await restarting
	expect(signal.aborted).toBe(true)
	const current = registry.getInstance(node) as Stream
	expect(current).not.toBe(old)
	expect(current.config.target).toBe('initial')
	expect(config.getAppliedConfigRevision(node)).toBe(config.getConfigRevision(node))
})

const richConfig = v.object({
	routes: v.optional(
		v.map(v.union([v.number(), v.string()]), v.string()),
		() => new Map<number | string, string>(),
	),
	codes: v.optional(v.set(v.string()), () => new Set<string>()),
})

class RichDelivery extends PluginPart<RichOwner> {
	declare static readonly $spec: typeof target
	readonly config = this.$use.config(target)
	private control!: ConfigControl<typeof target>
	view() {
		return this.control.get()
	}
	save(targetValue: string, rev: string) {
		return this.control.patch({ set: { target: targetValue } }, { expectedManagedRevision: rev })
	}
	init(init: PluginInit) {
		this.control = init.configControl(target)
		init.onConfigUpdate(this.config, () => {})
	}
}

@Plugin()
class RichOwner extends BasePlugin {
	declare static readonly $spec: {
		readonly config: typeof richConfig
		readonly parts: { readonly delivery: typeof RichDelivery }
	}
	readonly config = this.$use.config(richConfig)
	readonly delivery = this.$use.part(RichDelivery)
	private control!: ConfigControl<typeof richConfig>
	refuse = false
	attempts = 0
	nestedCode = ''
	view() {
		return this.control.get()
	}
	removeChild(expectedManagedRevision: string) {
		return this.control.patch(
			{ remove: [['delivery', 'target'] as never] },
			{ expectedManagedRevision },
		)
	}
	save(routes: Map<number | string, string>, expectedManagedRevision: string) {
		return this.control.patch({ set: { routes } }, { expectedManagedRevision })
	}
	init(init: PluginInit) {
		this.control = init.configControl(richConfig)
		init.onConfigUpdate(this.config, async ({ desired }) => {
			this.attempts++
			const nested = await this.view()
			if (nested.ok === false) this.nestedCode = nested.code
			desired.routes.clear()
			if (this.refuse) throw new Error('try again')
		})
	}
}

it('rejects the first managed config read after the generation stops', async () => {
	await using host = await createHost({ document: 'session', plugins: [plugin(RichOwner)] })
	await host.start()
	const node = RichOwner.nodeAddress()
	await host.startNode(node)
	const instance = requirePluginService(host.ctx).getInstance(node) as RichOwner
	await host.stopNode(node)
	expect(await instance.view()).toMatchObject({ ok: false, code: 'generation_changed' })
})

it('reads the owner configuration without enumerating the dependency graph', async () => {
	await using host = await createHost({ document: 'session', plugins: [plugin(RichOwner)] })
	await host.start()
	const node = RichOwner.nodeAddress()
	await host.startNode(node)
	const registry = requirePluginService(host.ctx)
	const instance = registry.getInstance(node) as RichOwner
	using adjacency = vi.spyOn(registry, 'readCommittedDependencyAdjacency')
	expect(await instance.view()).toMatchObject({ ok: true })
	expect(adjacency).not.toHaveBeenCalled()
})

it('conditionally persists the owner slice, isolates rich values, and retries a failed revision', async () => {
	await using host = await createHost({
		document: 'session',
		plugins: [plugin(RichOwner, { autoStart: true })],
	})
	await host.start()
	const node = RichOwner.nodeAddress()
	const instance = requirePluginService(host.ctx).getInstance(node) as RichOwner
	const before = await instance.view()
	if (before.ok === false) throw new Error(before.message)
	expect(Object.keys(before.config)).not.toContain('delivery')
	expect(await instance.removeChild(before.managedRevision)).toMatchObject({
		ok: false,
		code: 'mutation_rejected',
	})
	expect(await host.config.patch(node, { set: { delivery: new Date(0) } })).toMatchObject({
		ok: false,
		code: 'validation_failed',
	})
	expect(await instance.view()).toMatchObject({ managedRevision: before.managedRevision })
	instance.refuse = true
	const routes = new Map<number | string, string>([
		[1, 'east'],
		['1', 'west'],
	])
	const result = await instance.save(routes, before.managedRevision)
	if (result.ok === false) throw new Error(result.message)
	expect(result.application).toBe('saved-not-applied')
	expect(instance.nestedCode).toBe('host_busy')
	const saved = await host.config.get(node)
	if (saved.ok === false) throw new Error(saved.message)
	expect(saved.applyFailure).toMatchObject({ code: 'listener_failed', path: [] })
	routes.clear()
	;(saved.config.routes as Map<unknown, unknown>).clear()
	instance.refuse = false
	expect(await host.config.apply(node, result.desiredRevision)).toMatchObject({
		ok: true,
		application: 'applied',
		persistence: { status: 'unchanged' },
	})
	expect(instance.attempts).toBe(2)
	expect([...instance.config.routes]).toEqual([
		[1, 'east'],
		['1', 'west'],
	])
	instance.config.routes.clear()
	const after = await instance.view()
	if (after.ok === false) throw new Error(after.message)
	expect(after.config.routes.size).toBe(2)
	expect(await host.config.apply(node, result.desiredRevision)).toMatchObject({
		ok: true,
		application: 'applied',
	})
	expect(await host.config.apply(node, result.desiredRevision + 1)).toMatchObject({
		ok: false,
		code: 'revision_conflict',
	})
	expect(await instance.save(routes, before.managedRevision)).toMatchObject({
		ok: false,
		code: 'revision_conflict',
	})
	const part = await instance.delivery.view()
	if (part.ok === false) throw new Error(part.message)
	expect(Object.keys(part.config)).toEqual(['target'])
	expect(await instance.delivery.save('east', part.managedRevision)).toMatchObject({
		ok: true,
		config: { target: 'east' },
	})
	expect(instance.refuse).toBe(false)
	await host.stopNode(node)
	expect(await instance.view()).toMatchObject({ ok: false, code: 'generation_changed' })
})

const shaped = v.pipe(
	v.object({ shape: v.optional(v.string(), 'plain') }),
	v.transform(({ shape }) => (shape === 'map' ? new Map([['value', 3]]) : { value: 3 })),
)
class ShapePart extends PluginPart<Composite> {
	declare static readonly $spec: typeof shaped
	config = this.$use.config(shaped)
}
@Plugin()
class Composite extends BasePlugin {
	declare static readonly $spec: { readonly parts: { readonly part: typeof ShapePart } }
	part = this.$use.part(ShapePart)
}
it('rejects non-record transform outputs at the exact Part before publishing a composite', async () => {
	await using host = await createHost({
		plugins: [plugin(Composite, { autoStart: true })],
		document: 'session',
	})
	await host.start()
	const node = Composite.nodeAddress()
	const before = await host.config.get(node)
	expect(await host.config.patch(node, { set: { part: { shape: 'map' } } })).toMatchObject({
		ok: false,
		code: 'validation_failed',
		errors: {
			_root: { part: [{ path: ['part'], message: expect.stringContaining('plain object') }] },
		},
	})
	expect(await host.config.get(node)).toEqual(before)
})

const ownSettingsSchema = v.object({ helper: v.optional(v.string(), 'local') })

class LocalHelper extends PluginPart<OwnSettings> {}
class OwnSettings extends PluginPart<LocalOwner> {
	declare static readonly $spec: typeof ownSettingsSchema
	readonly helper = this.$use.part(LocalHelper)
	readonly config = this.$use.config(ownSettingsSchema)
	private control!: ConfigControl<typeof ownSettingsSchema>

	init(init: PluginInit) {
		this.control = init.configControl(this.config)
		init.onConfigUpdate(this.config, ({ desired }) => {
			return desired.helper === 'restart' ? { restartRequired: true } : undefined
		})
	}
	read() {
		return this.control.get()
	}
	write(helper: string, expectedManagedRevision: string) {
		return this.control.patch({ set: { helper } }, { expectedManagedRevision })
	}
	restore(expectedManagedRevision: string) {
		return this.control.reset({ expectedManagedRevision })
	}
}

@Plugin()
class LocalOwner extends BasePlugin {
	declare static readonly $spec: { readonly parts: { readonly settings: typeof OwnSettings } }
	readonly settings = this.$use.part(OwnSettings)
}

it('injects and edits a Part field that shares a name with a configless child Part', async () => {
	const node = LocalOwner.nodeAddress()
	await using host = await createHost({
		document: 'session',
		plugins: [plugin(LocalOwner, { autoStart: true })],
	})
	await host.start()
	const current = () => (requirePluginService(host.ctx).getInstance(node) as LocalOwner).settings
	expect(current().config.helper).toBe('local')
	const before = await current().read()
	if (before.ok === false) throw new Error(before.message)
	const saved = await current().write('edited', before.managedRevision)
	if (saved.ok === false) throw new Error(saved.message)
	expect(saved).toMatchObject({ application: 'applied', managedInput: { helper: 'edited' } })
	expect(current().config.helper).toBe('edited')
	const pending = await current().write('restart', saved.managedRevision)
	expect(pending).toMatchObject({
		ok: true,
		application: 'saved-not-applied',
		applyFailure: { code: 'restart_required', path: [] },
	})
	expect(current().config.helper).toBe('edited')
	await host.restartNode(node)
	expect(current().config.helper).toBe('restart')
	const latest = await current().read()
	if (latest.ok === false) throw new Error(latest.message)
	await expect(current().restore(latest.managedRevision)).resolves.toMatchObject({
		ok: true,
		config: { helper: 'local' },
		managedInput: null,
	})
})

class LeafSettings extends PluginPart<SettingsGroup> {
	declare static readonly $spec: typeof target
	config = this.$use.config(target)
	private control!: ConfigControl<typeof target>

	init(init: PluginInit) {
		this.control = init.configControl(this.config)
		init.onConfigUpdate(this.config, ({ desired }) =>
			desired.target === 'reload' ? { restartRequired: true } : undefined,
		)
	}
	read() {
		return this.control.get()
	}
	write(value: string, expectedManagedRevision: string) {
		return this.control.patch({ set: { target: value } }, { expectedManagedRevision })
	}
}
class SettingsGroup extends PluginPart<MirroredSettings> {
	declare static readonly $spec: { readonly parts: { readonly leaf: typeof LeafSettings } }
	leaf = this.$use.part(LeafSettings)
}
const emptySchema = v.object({})
@Plugin()
class MirroredSettings extends BasePlugin {
	declare static readonly $spec: {
		readonly config: typeof emptySchema
		readonly parts: {
			readonly left: typeof SettingsGroup
			readonly right: typeof SettingsGroup
		}
	}
	config = this.$use.config(emptySchema)
	left = this.$use.part(SettingsGroup)
	right = this.$use.part(SettingsGroup)
}

it('keeps nested occurrences of a configless group isolated through an update and restart', async () => {
	await using host = await createHost({
		document: 'session',
		plugins: [plugin(MirroredSettings, { autoStart: true })],
	})
	await host.start()
	const node = MirroredSettings.nodeAddress()
	const current = () => requirePluginService(host.ctx).getInstance(node) as MirroredSettings
	const original = current()
	const left = original.left.leaf
	const before = await left.read()
	if (before.ok === false) throw new Error(before.message)
	expect(await left.write('west', before.managedRevision)).toMatchObject({
		ok: true,
		application: 'applied',
	})
	expect(original.config).toEqual({})
	expect(original.right.leaf.config.target).toBe('initial')
	const result = await host.config.patch(node, { set: { right: { leaf: { target: 'reload' } } } })
	expect(result).toMatchObject({
		application: 'saved-not-applied',
		applyFailure: { code: 'restart_required', path: ['right', 'leaf'] },
	})
	await host.restartNode(node)
	expect(await left.read()).toMatchObject({ ok: false, code: 'generation_changed' })
	expect(current().left.leaf.config.target).toBe('west')
	expect(current().right.leaf.config.target).toBe('reload')
})

let sharedPreset: Readonly<{ label: string }> | undefined
const presetSchema = v.pipe(
	v.object({ label: v.optional(v.string(), 'initial'), usePreset: v.optional(v.boolean()) }),
	v.transform(({ label, usePreset }) => (usePreset && sharedPreset ? sharedPreset : { label })),
)
@Plugin()
class PresetReader extends BasePlugin {
	static readonly forkable = true
	declare static readonly $spec: typeof presetSchema
	config = this.$use.config(presetSchema)
	private control!: ConfigControl<typeof presetSchema>

	init(init: PluginInit) {
		this.control = init.configControl(this.config)
		init.onConfigUpdate(this.config, () => {})
	}
	read() {
		return this.control.get()
	}
}

it('retains both fork bindings when a schema returns a field already published by its sibling', async () => {
	const source = PresetReader.fork('source').nodeAddress()
	const copy = PresetReader.fork('copy').nodeAddress()
	await using host = await createHost({
		document: 'session',
		plugins: [
			PresetReader,
			plugin(PresetReader.fork('source'), { autoStart: true }),
			plugin(PresetReader.fork('copy'), { autoStart: true }),
		],
	})
	await host.start()
	const registry = requirePluginService(host.ctx)
	const sourceReader = registry.getInstance(source) as PresetReader
	const copyReader = registry.getInstance(copy) as PresetReader
	expect(await host.config.patch(source, { set: { label: 'preset' } })).toMatchObject({
		application: 'applied',
	})
	sharedPreset = sourceReader.config
	expect(await host.config.patch(copy, { set: { usePreset: true } })).toMatchObject({
		application: 'applied',
	})
	expect(copyReader.config).toEqual(sourceReader.config)
	expect(copyReader.config).not.toBe(sourceReader.config)
	for (const instance of [sourceReader, copyReader])
		expect(await instance.read()).toMatchObject({ ok: true, config: { label: 'preset' } })
})
