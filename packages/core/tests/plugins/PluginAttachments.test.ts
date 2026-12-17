import { enterOwnerInvocation } from '@pluxel/core/invocation'
import {
	BasePlugin,
	PLUXEL_SPEC,
	Plugin,
	PluginPart,
	definePluginRef,
	type PluginAttachmentContext,
	type PluginInit,
} from '@pluxel/core'
import {
	CALLER_CONTEXT_BIND,
	isPluginGenerationContext,
	type CorePluginLifecycleHooks,
} from '@pluxel/core/internal'
import { createCoreContextHost } from '@pluxel/core/host'
import { createCoreInternalTestHost } from '@pluxel/core/internal/test'
import { __setPluginDefinition, PLUGIN_LOWERING_ABI_VERSION } from '@pluxel/core/toolchain'
import { expect, it, vi } from 'vitest'

@Plugin()
class Chat extends BasePlugin {
	static readonly [PLUXEL_SPEC] = { forkable: true } as const
	readonly events = this.ctx.events.group((channel) => ({ messages: channel<readonly [string]>() }))
	readonly messages = this.events.messages
	readonly actions = {
		current: () => 1,
		[CALLER_CONTEXT_BIND]() {
			return this.current
		},
	}

	count = 0

	provideReceiver(capture?: (receiver: Chat) => void) {
		capture?.(this)
		return this
	}

	get receiver() {
		return this.provideReceiver()
	}

	caller() {
		return this.ctx.caller
	}

	async wait(release: Promise<void>) {
		await release
		return this.receiver
	}
}
const ChatRef = definePluginRef<Chat>()

class ChatRoutes extends PluginPart<Weather> {
	readonly contexts: PluginAttachmentContext[] = []
	readonly providers: Chat[] = []
	readonly messages: string[] = []
	cleanups = 0

	protected override init(init: PluginInit) {
		init.attachTo(ChatRef, (chat, ctx) => {
			expect(ctx.parent).toBe(this.ctx)
			expect(ctx.pluginInfo).toBe(this.ctx.pluginInfo)
			expect(ctx.vault).toBe(this.ctx.vault)
			expect(ctx.effects).not.toBe(this.ctx.effects)
			expect(isPluginGenerationContext(ctx)).toBe(false)
			expect(chat.caller()).toBe(ctx)
			this.contexts.push(ctx)
			this.providers.push(chat)
			chat.events.messages.on((message) => {
				this.messages.push(message)
			})
			return {
				dispose: () => {
					expect(ctx.signal.aborted).toBe(true)
					expect(chat.caller()).toBe(ctx)
					this.cleanups++
				},
			}
		})
	}
}

@Plugin()
class Weather extends BasePlugin {
	readonly first = this.$use.part(ChatRoutes)
	readonly second = this.$use.part(ChatRoutes)
	stopped = false
	protected override init() {
		return () => {
			this.stopped = true
		}
	}
}

@Plugin()
class Forecast extends BasePlugin {
	constructor(readonly weather: Weather) {
		super()
	}
}

it('changes registrations on provider arrival, replacement and recovery while retaining both Part occurrences and downstream', async () => {
	await using host = createCoreInternalTestHost()
	host.add([Weather, Forecast])
	await host.commit()
	const weather = host.require(Weather)
	const api = host.require(Forecast)
	expect(weather.first.contexts).toHaveLength(0)

	const firstChat = await host.start(Chat)
	firstChat.messages.emit('first')
	expect(weather.first.messages).toEqual(['first'])
	expect(weather.second.messages).toEqual(['first'])
	expect(weather.first.contexts[0]).not.toBe(weather.second.contexts[0])
	host.restart(Chat)
	await host.commit()
	const nextChat = host.require(Chat)
	expect(firstChat.messages.count()).toBe(0)
	expect(nextChat.messages.count()).toBe(2)
	nextChat.messages.emit('second')
	for (const part of [weather.first, weather.second]) {
		expect(part.cleanups).toBe(1)
		expect(part.contexts).toHaveLength(2)
		expect(part.messages).toEqual(['first', 'second'])
		expect(() => part.providers[0]!.caller()).toThrow(/stopped/)
	}
	host.remove(Chat)
	await host.commit()
	expect(weather.first.contexts[1]!.signal.aborted).toBe(true)
	await host.start(Chat)
	expect(weather.first.contexts).toHaveLength(3)
	expect(weather.stopped).toBe(false)
	expect(host.require(Weather)).toBe(weather)
	expect(host.require(Forecast)).toBe(api)

	// Withdrawing both endpoints in the same commit releases each registration once.
	host.remove([Forecast, Weather, Chat])
	await host.commit()
	expect(weather.first.cleanups).toBe(3)
	expect(weather.second.cleanups).toBe(3)
	expect(weather.stopped).toBe(true)
})

it('severs the provider prototype and withdraws retained attachment receivers and cached methods', async () => {
	await using host = createCoreInternalTestHost()
	host.add([Chat, Weather])
	await host.commit()
	const part = host.require(Weather).first
	const provider = part.providers[0]!
	const cached = provider.caller
	let receiver!: Chat
	let early!: Chat['caller']
	const returned = provider.provideReceiver((self) => {
		receiver = self
		early = self.caller
		expect(self.receiver).toBe(self)
		expect(self.actions).toBe(provider.actions)
	})
	expect(returned).toBe(provider)
	expect(early).toBe(cached)
	expect(early()).toBe(part.contexts[0])
	for (const view of [provider, receiver]) {
		expect(view).toBeInstanceOf(Chat)
		expect(view.constructor).toBe(Chat)
		expect(Object.isExtensible(view)).toBe(false)
		expect(view.caller()).toBe(part.contexts[0])
		view.count++
	}
	expect(host.require(Chat).count).toBe(2)
	expect(provider.caller).toBe(cached)
	const late = receiver.caller
	host.restart(Chat)
	await host.commit()
	expect(part.cleanups).toBe(1)
	expect(host.require(Weather).first).toBe(part)
	expect(cached).toThrow(/stopped/)
	expect(early).toThrow(/stopped/)
	expect(late).toThrow(/stopped/)
	for (const view of [provider, receiver]) {
		expect(() => view.ctx).toThrow(/stopped/)
		expect(() => view.count++).toThrow(/stopped/)
		expect(() => view.constructor).toThrow(TypeError)
	}
	expect(part.providers[1]!.count).toBe(0)
})

it('keeps the exact method returned by each capability binding until the attachment closes', async () => {
	await using host = createCoreInternalTestHost()
	host.add([Chat, Weather])
	await host.commit()
	const view = host.require(Weather).first.providers[0]!
	const first = view.actions as unknown as () => number
	host.require(Chat).actions.current = () => 2
	const second = view.actions as unknown as () => number
	expect(second()).toBe(2)
	expect(first()).toBe(1)
	host.remove(Chat)
	await host.commit()
	expect(first).toThrow(/stopped/)
	expect(second).toThrow(/stopped/)
})

it('observes the concrete default node while an independent provider fork keeps running', async () => {
	await using host = createCoreInternalTestHost()
	const fork = host.fork(Chat, 'other')
	host.add(Weather)
	await host.commit()
	const weather = host.require(Weather)
	expect(host.isRunning(fork)).toBe(true)
	expect(weather.first.contexts).toHaveLength(0)
	await host.start(Chat)
	expect(weather.first.contexts).toHaveLength(1)
	host.remove(Chat)
	await host.commit()
	expect(host.isRunning(fork)).toBe(true)
	expect(weather.first.cleanups).toBe(1)
	expect(weather.first.contexts).toHaveLength(1)
})

it('removes owner-bound subscriptions when the consumer stops first', async () => {
	await using host = createCoreInternalTestHost()
	const chat = await host.start(Chat)
	const weather = await host.start(Weather)
	chat.messages.emit('online')
	host.remove(Weather)
	await host.commit()
	chat.messages.emit('offline')
	expect(weather.first.messages).toEqual(['online'])
	expect(weather.second.messages).toEqual(['online'])
	expect(() => weather.first.providers[0]!.caller()).toThrow(/stopped/)
	expect(host.require(Chat)).toBe(chat)
})

it('cancels incoming work and drains outgoing calls before unregistering from a live provider', async () => {
	await using host = createCoreInternalTestHost()
	host.add([Chat, Weather])
	await host.commit()
	const part = host.require(Weather).first
	const ctx = part.contexts[0]!
	const lease = enterOwnerInvocation(ctx)
	const release = Promise.withResolvers<void>()
	const aborted = Promise.withResolvers<void>()
	ctx.signal.addEventListener('abort', () => aborted.resolve(), { once: true })
	const outgoing = part.providers[0]!.wait(release.promise)
	host.remove(Chat)
	const stopping = host.commit()
	try {
		await aborted.promise
		expect(lease.signal.aborted).toBe(true)
		expect(() => enterOwnerInvocation(ctx)).toThrow(/stopped/)
		lease.dispose()
		await new Promise((resolve) => setImmediate(resolve))
		expect(part.cleanups).toBe(0)
	} finally {
		lease.dispose()
		release.resolve()
		expect(await outgoing).toBe(part.providers[0])
		await stopping
	}
	expect(part.cleanups).toBe(1)
	expect(() => part.providers[0]!.caller()).toThrow(/stopped/)
})

let failRegistration = true
let attempts = 0
let releases = 0

class FailingRoute extends PluginPart<Contributor> {
	protected override init(init: PluginInit) {
		init.attachTo(ChatRef, (_chat, ctx) => {
			attempts++
			ctx.effects.defer(() => {
				releases++
				if (failRegistration) throw new Error('route cleanup failed')
			})
			if (failRegistration) throw new Error('route setup failed')
		})
	}
}
@Plugin()
class Contributor extends BasePlugin {
	readonly routes = this.$use.part(FailingRoute)
}

it('rolls back a failed registration, reports both failures and retries only for a new pair', async () => {
	attempts = releases = 0
	failRegistration = true
	await using host = createCoreInternalTestHost()
	host.add([Chat, Contributor])
	const { lifecycleReport } = await host.commitAllowFail()
	expect(lifecycleReport.issues.map((issue) => issue.kind)).toEqual([
		'attachment_setup_failed',
		'attachment_cleanup_failed',
	])
	for (const issue of lifecycleReport.issues) {
		expect(issue.plugin.definition.exportName).toBe('Contributor')
		expect(issue.error).toMatchObject({
			partPath: ['routes'],
			attachment: { target: Chat.nodeAddress().definition, site: expect.any(Number) },
		})
	}
	expect(lifecycleReport.issues[0]?.error?.message).toBe('route setup failed')
	expect(releases).toBe(1)
	const contributor = host.require(Contributor)
	expect(host.isRunning(Chat)).toBe(true)
	expect(host.isRunning(Contributor)).toBe(true)
	failRegistration = false
	await host.start(Weather)
	expect(attempts).toBe(1)
	host.restart(Chat)
	await host.commit()
	expect(attempts).toBe(2)
	expect(host.require(Contributor)).toBe(contributor)
	host.remove(Contributor)
	await host.commit()
	expect(releases).toBe(2)
})

@Plugin()
class ClosedRegistration extends BasePlugin {
	releases = 0
	protected override init(init: PluginInit) {
		init.attachTo(ChatRef, (_provider, ctx) => {
			void ctx.effects.dispose()
			return () => {
				this.releases++
			}
		})
	}
}

it('releases a returned registration even when setup already closed its effects', async () => {
	await using host = createCoreInternalTestHost()
	host.add([Chat, ClosedRegistration])
	const { lifecycleReport } = await host.commitAllowFail()
	expect(lifecycleReport.issues.map((issue) => issue.kind)).toEqual(['attachment_setup_failed'])
	expect(host.require(ClosedRegistration).releases).toBe(1)
})

it('rejects a dynamic optional lookup with no lowered restart edge', async () => {
	class UndeclaredOptional extends BasePlugin {
		protected override init(init: PluginInit) {
			init.optional(ChatRef)
		}
	}
	Plugin()(UndeclaredOptional)
	__setPluginDefinition(UndeclaredOptional, {
		abiVersion: PLUGIN_LOWERING_ABI_VERSION,
		kind: 'plugin',
		definition: {
			entry: { kind: 'source-entry', sourceSpace: 'app', path: 'test/undeclared-optional.ts' },
			exportName: 'UndeclaredOptional',
		},
	})
	await using host = createCoreInternalTestHost()
	host.add([Chat, UndeclaredOptional])
	const summary = await host.commitAllowFail()
	expect(summary.lifecycleReport.issues).toMatchObject([
		{ kind: 'start_failed', message: expect.stringContaining('lowered declaration') },
	])
})

@Plugin()
class BlockingRegistration extends BasePlugin {
	readonly release = Promise.withResolvers<void>()
	readonly finished = Promise.withResolvers<void>()
	provider?: Chat

	protected override init(init: PluginInit) {
		init.attachTo(ChatRef, (chat, ctx) => {
			this.provider = chat
			return async () => {
				await this.release.promise
				expect(chat.caller()).toBe(ctx)
				this.finished.resolve()
			}
		})
	}
}

it.each([Chat, BlockingRegistration])(
	'prevents overlapping registrations when %s is replaced during a slow attachment drain',
	async (endpoint) => {
		await using host = createCoreInternalTestHost({ execution: { drainTimeoutMs: 25 } })
		host.add([Chat, BlockingRegistration])
		await host.commit()
		const first = host.require(BlockingRegistration)
		const previous = first.provider!
		try {
			host.restart(endpoint)
			const { lifecycleReport } = await host.commitAllowFail()
			expect(lifecycleReport.issues.map((issue) => issue.kind)).toEqual([
				'drain_failed',
				'attachment_setup_failed',
			])
			expect(host.require(BlockingRegistration).provider).toBe(
				endpoint === Chat ? previous : undefined,
			)
		} finally {
			first.release.resolve()
			host.require(BlockingRegistration).release.resolve()
			await first.finished.promise
		}
		await vi.waitFor(() => expect(() => previous.caller()).toThrow(/stopped/))
		host.restart(Chat)
		await host.commit()
		expect(host.require(BlockingRegistration).provider).toBeInstanceOf(Chat)
	},
)

let unblock: Promise<void>
@Plugin()
class SlowRollback extends BasePlugin {
	protected override init(init: PluginInit) {
		init.attachTo(ChatRef, (_chat, ctx) => {
			ctx.effects.defer(async () => {
				await unblock
				throw new Error('late route cleanup')
			})
			throw new Error('route setup failed')
		})
	}
}

it('bounds rollback and publishes its late failure on the originating operation', async () => {
	const release = Promise.withResolvers<void>()
	unblock = release.promise
	await using host = createCoreInternalTestHost({ execution: { drainTimeoutMs: 25 } })
	host.add([Chat, SlowRollback])
	const reports = new Map<string, string[]>()
	const unsubscribe = host.pluginService.subscribeCommitted((commit) => {
		const kinds = commit.lifecycleReport.issues.map((issue) => issue.message)
		if (kinds.some((message) => message.includes('late route cleanup'))) reports.set('late', kinds)
	})
	try {
		const initial = await host.commitAllowFail()
		expect(initial.lifecycleReport.issues.map((issue) => issue.message)).toEqual([
			expect.stringContaining('route setup failed'),
			expect.stringContaining('rollback timed out'),
		])
		await host.start(Weather)
		release.resolve()
		await vi.waitFor(() =>
			expect(reports.get('late')).toEqual([
				expect.stringContaining('route setup failed'),
				expect.stringContaining('rollback timed out'),
				expect.stringContaining('late route cleanup'),
			]),
		)
		expect(host.last()?.lifecycleReport.ok).toBe(true)
	} finally {
		release.resolve()
		unsubscribe()
	}
})

@Plugin()
class SnapshotFirst extends BasePlugin {
	available = false
	setups = 0
	closes = 0
	protected override init(init: PluginInit) {
		const chat = init.optional(ChatRef)
		this.available = !!chat
		init.attachTo(ChatRef, () => {
			this.setups++
			return () => {
				this.closes++
			}
		})
	}
}
@Plugin()
class AttachmentFirst extends BasePlugin {
	available = false
	setups = 0
	closes = 0
	protected override init(init: PluginInit) {
		init.attachTo(ChatRef, () => {
			this.setups++
			return () => {
				this.closes++
			}
		})
		const chat = init.optional(ChatRef)
		this.available = !!chat
	}
}

it.each([SnapshotFirst, AttachmentFirst])(
	'honors both declarations in %s independently of their order',
	async (Consumer) => {
		await using host = createCoreInternalTestHost()
		const absent = await host.start(Consumer)
		expect(absent.available).toBe(false)
		await host.start(Chat)
		const online = host.require(Consumer)
		expect(online).not.toBe(absent)
		expect(online.available).toBe(true)
		expect(online.setups).toBe(1)
		host.restart(Chat)
		await host.commit()
		expect(online.closes).toBe(1)
		expect(host.require(Consumer).setups).toBe(1)
	},
)

it('attaches only generations accepted by the host, after preparation and before publication', async () => {
	const events: string[] = []
	let reject = true
	const hooks: CorePluginLifecycleHooks = {
		settleGenerations: ({ started }) => {
			const chat = started.find(
				(ctx) => ctx.pluginInfo.nodeAddress.definition.exportName === 'Chat',
			)
			return reject && chat ? [{ ctx: chat, error: new Error('chat rejected') }] : undefined
		},
		prepareCommit: () => {
			events.push('prepare')
		},
		publishCommit: () => {
			events.push(`publish:${host.get(Weather)?.first.contexts.length}`)
			return undefined
		},
	}
	await using host = createCoreInternalTestHost(
		{},
		{
			createRootContext: (config) =>
				createCoreContextHost({ ...config, createLifecycleHooks: () => hooks }).createRoot(),
		},
	)
	host.add([Weather, Chat])
	await host.commitAllowFail()
	const weather = host.require(Weather)
	expect(weather.first.contexts).toHaveLength(0)
	reject = false
	host.restart(Chat)
	await host.commit()
	expect(weather.first.contexts).toHaveLength(1)
	expect(events).toEqual(['prepare', 'publish:0', 'prepare', 'publish:1'])
})
