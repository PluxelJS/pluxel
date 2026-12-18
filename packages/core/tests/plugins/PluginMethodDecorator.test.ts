import { describe, expect, it } from 'vitest'
import {
	BasePlugin,
	Plugin,
	PluginPart,
	pluginMethodDecorator,
	type PluginContext,
	type PluginDefinitionAddress,
	type PluginToken,
} from '@pluxel/core'
import { createCoreTestHost } from '@pluxel/core/internal/test'
import {
	__setPluginDefinition,
	__setPluginPartRequires,
	__setPluginParts,
	PLUGIN_LOWERING_ABI_VERSION,
} from '@pluxel/core/toolchain'

let nextId = 0
function defAddr(exportName: string): PluginDefinitionAddress {
	return {
		entry: {
			kind: 'source-entry',
			sourceSpace: 'app',
			path: `tests/plugin-method-decorator-${++nextId}.ts`,
		},
		exportName,
	}
}

function lowerAbstract(ctor: PluginToken, name: string) {
	__setPluginDefinition(ctor, {
		abiVersion: PLUGIN_LOWERING_ABI_VERSION,
		kind: 'abstract',
		definition: defAddr(name),
	})
}

function lowerConcrete(
	ctor: new (...args: any[]) => BasePlugin,
	name: string,
	options: {
		provides?: PluginToken
		requires?: readonly PluginToken[]
		forkable?: true
	} = {},
) {
	Plugin(options.provides ? { provides: options.provides } : undefined)(ctor as never)
	__setPluginDefinition(ctor as never, {
		abiVersion: PLUGIN_LOWERING_ABI_VERSION,
		kind: 'plugin',
		definition: defAddr(name),
		...(options.requires
			? { constructorRequires: options.requires.map((dep) => dep.definitionAddress()) }
			: {}),
		...(options.provides ? { provides: options.provides.definitionAddress() } : {}),
		...(options.forkable ? { forkable: true as const } : {}),
	})
}

function createCacheFixtures() {
	abstract class CacheToken extends BasePlugin {
		abstract readonly label: string
		abstract getOrCompute(key: string, compute: () => unknown): unknown
		abstract readonly callers: PluginContext[]
	}
	lowerAbstract(CacheToken, 'CacheToken')

	class MemoryCache extends CacheToken {
		static readonly forkable = true
		readonly callers: PluginContext[] = []
		private readonly store = new Map<string, unknown>()
		get label(): string {
			const addr = this.ctx.pluginInfo.nodeAddress
			return addr.variant === 'fork' ? `memory:${addr.forkId}` : 'memory:default'
		}
		getOrCompute(key: string, compute: () => unknown): unknown {
			if (this.ctx.caller) this.callers.push(this.ctx.caller)
			if (this.store.has(key)) return this.store.get(key)
			const value = compute()
			this.store.set(key, value)
			return value
		}
	}
	lowerConcrete(MemoryCache, 'MemoryCache', { provides: CacheToken, forkable: true })

	class AlternateCache extends CacheToken {
		readonly label = 'alternate'
		readonly callers: PluginContext[] = []
		getOrCompute(_key: string, compute: () => unknown): unknown {
			if (this.ctx.caller) this.callers.push(this.ctx.caller)
			return `alt:${String(compute())}`
		}
	}
	lowerConcrete(AlternateCache, 'AlternateCache', { provides: CacheToken })

	return { CacheToken, MemoryCache, AlternateCache }
}

const { CacheToken, MemoryCache, AlternateCache } = createCacheFixtures()
type CacheToken = InstanceType<typeof CacheToken>

describe('pluginMethodDecorator', () => {
	it('penetrates CallReceiver facades, enforces constructor DI, and honors providerDefaults and dependencyOverrides', async () => {
		const DirectCache = () =>
			pluginMethodDecorator(CacheToken, function (original, cache, key, ...args) {
				const argKey = `${String(key)}:${JSON.stringify(args)}`
				return cache.getOrCompute(
					argKey,
					() => `${cache.label}:${String(original.apply(this, args))}`,
				)
			})

		class Worker extends BasePlugin {
			static readonly forkable = true
			computations = 0
			constructor(private readonly _cache: CacheToken) {
				super()
				void this._cache
			}

			@DirectCache()
			compute(input: string): string {
				this.computations++
				return input.toUpperCase()
			}
		}
		lowerConcrete(Worker, 'Worker', { requires: [CacheToken], forkable: true })

		class Consumer extends BasePlugin {
			constructor(readonly worker: Worker) {
				super()
			}
		}
		lowerConcrete(Consumer, 'Consumer', { requires: [Worker] })

		class UndeclaredWorker extends BasePlugin {
			@DirectCache()
			compute(input: string): string {
				return input
			}
		}
		lowerConcrete(UndeclaredWorker, 'UndeclaredWorker')

		await using host = createCoreTestHost()
		const eastCache = MemoryCache.fork('east')
		const eastWorker = Worker.fork('east')
		await host.commit((change) => {
			change.add([
				MemoryCache,
				eastCache,
				AlternateCache,
				Worker,
				eastWorker,
				Consumer,
				UndeclaredWorker,
			])
			change.dependencies.setDefault({ token: CacheToken, provider: MemoryCache })
			change.dependencies.setOverride({
				consumer: eastWorker,
				token: CacheToken,
				provider: eastCache,
			})
			return undefined
		})

		const defaultWorker = host.require(Worker)
		const consumer = host.require(Consumer)
		const defaultCache = host.require(MemoryCache)
		const eastCacheInstance = host.require(eastCache)

		// Calling via external consumer facade penetrates CallReceiver and attributes caller to Worker, not Consumer.
		expect(consumer.worker.compute('a')).toBe('memory:default:A')
		expect(defaultWorker.compute('a')).toBe('memory:default:A')
		expect(defaultWorker.computations).toBe(1)
		expect(defaultCache.callers).toEqual([defaultWorker.ctx, defaultWorker.ctx])

		// Overridden fork follows its committed binding (eastCache), not the default MemoryCache.
		const forkedWorker = host.require(eastWorker)
		expect(forkedWorker.compute('b')).toBe('memory:east:B')
		expect(eastCacheInstance.callers).toEqual([forkedWorker.ctx])

		// Switching provider default to AlternateCache routes non-overridden Worker to AlternateCache.
		await host.commit((change) =>
			change.dependencies.setDefault({ token: CacheToken, provider: AlternateCache }),
		)
		const refreshedConsumer = host.require(Consumer)
		expect(refreshedConsumer.worker.compute('c')).toBe('alt:alternate:C')
		expect(host.require(AlternateCache).callers).toEqual([host.require(Worker).ctx])

		// Undeclared dependency fails fast with a clear constructor DI error.
		expect(() => host.require(UndeclaredWorker).compute('x')).toThrow(
			/constructor dependency on the owning Plugin or PluginPart/i,
		)
	})

	it('manages one per-generation state slot per (ownerCtx, key), cleans up on stop, and never caches failed setup', async () => {
		let setupCalls = 0
		let failSetup = true
		const disposedSlots: string[] = []

		const StatefulDecorator = () =>
			pluginMethodDecorator(CacheToken, {
				setup(provider, ownerCtx, method) {
					setupCalls++
					if (failSetup) {
						throw new Error('temporary setup failure')
					}
					const slotId = `${ownerCtx.pluginInfo.nodeAddress.variant}:${String(method)}:${setupCalls}`
					ownerCtx.effects.defer(() => {
						disposedSlots.push(slotId)
					})
					return {
						slotId,
						label: provider.label,
						hits: 0,
					}
				},
				invoke(original, state, _provider, _method, ...args) {
					state.hits++
					return `${state.slotId}#${state.hits}:${String(original.apply(this, args))}`
				},
			})

		class StatefulPlugin extends BasePlugin {
			static readonly forkable = true
			constructor(private readonly _cache: CacheToken) {
				super()
				void this._cache
			}

			@StatefulDecorator()
			first(v: string): string {
				return v
			}

			@StatefulDecorator()
			second(v: string): string {
				return v
			}
		}
		lowerConcrete(StatefulPlugin, 'StatefulPlugin', { requires: [CacheToken], forkable: true })

		class CallerA extends BasePlugin {
			constructor(readonly target: StatefulPlugin) {
				super()
			}
		}
		lowerConcrete(CallerA, 'CallerA', { requires: [StatefulPlugin] })

		class CallerB extends BasePlugin {
			constructor(readonly target: StatefulPlugin) {
				super()
			}
		}
		lowerConcrete(CallerB, 'CallerB', { requires: [StatefulPlugin] })

		await using host = createCoreTestHost()
		const fork = StatefulPlugin.fork('west')
		await host.commit((change) => {
			change.add([MemoryCache, StatefulPlugin, fork, CallerA, CallerB])
			change.dependencies.setDefault({ token: CacheToken, provider: MemoryCache })
			return undefined
		})

		const raw = host.require(StatefulPlugin)
		const callerA = host.require(CallerA)
		const callerB = host.require(CallerB)
		const forked = host.require(fork)

		// Failed setup is never cached; subsequent calls retry until setup succeeds.
		expect(() => callerA.target.first('x')).toThrow('temporary setup failure')
		expect(() => raw.first('x')).toThrow('temporary setup failure')
		expect(setupCalls).toBe(2)

		failSetup = false
		// Direct call and multiple distinct caller facades share the exact same per-generation slot.
		expect(callerA.target.first('a')).toBe('default:first:3#1:a')
		expect(callerB.target.first('b')).toBe('default:first:3#2:b')
		expect(raw.first('c')).toBe('default:first:3#3:c')
		expect(setupCalls).toBe(3)

		// Distinct method key on the same generation gets its own slot.
		expect(callerA.target.second('d')).toBe('default:second:4#1:d')
		expect(setupCalls).toBe(4)

		// Distinct fork gets its own independent slot.
		expect(forked.first('e')).toBe('fork:first:5#1:e')
		expect(setupCalls).toBe(5)

		// Restarting StatefulPlugin disposes the old generation slots and creates fresh ones.
		await host.restart(StatefulPlugin)
		expect(disposedSlots).toEqual(['default:second:4', 'default:first:3'])
		expect(host.require(CallerA).target.first('f')).toBe('default:first:6#1:f')
		expect(setupCalls).toBe(6)
		// Unrelated fork kept its slot intact.
		expect(forked.first('g')).toBe('fork:first:5#2:g')
	})

	it('supports decorating PluginPart methods and enforces Part-level constructor DI', async () => {
		const PartDec = () =>
			pluginMethodDecorator(CacheToken, {
				setup(provider, ownerCtx, method) {
					return { ownerCtx, label: provider.label, method, count: 0 }
				},
				invoke(original, state, _provider, _method, ...args) {
					state.count++
					return {
						count: state.count,
						label: state.label,
						value: original.apply(this, args),
						ownerCtx: state.ownerCtx,
					}
				},
			})

		class DeclaredPart extends PluginPart<PartOwner> {
			constructor(private readonly _cache: CacheToken) {
				super()
				void this._cache
			}

			@PartDec()
			run(input: string): any {
				return `part:${input}`
			}
		}
		__setPluginPartRequires(DeclaredPart, {
			abiVersion: PLUGIN_LOWERING_ABI_VERSION,
			requires: [CacheToken.definitionAddress()],
		})

		class UndeclaredPart extends PluginPart<PartOwner> {
			@PartDec()
			run(input: string): any {
				return `undeclared:${input}`
			}
		}

		class PartOwner extends BasePlugin {
			readonly declared = (() => {
				const use = this.$use
				return use.part(DeclaredPart)
			})()
			readonly undeclared = (() => {
				const use = this.$use
				return use.part(UndeclaredPart)
			})()
			constructor(private readonly _cache: CacheToken) {
				super()
				void this._cache
			}
		}
		lowerConcrete(PartOwner, 'PartOwner', { requires: [CacheToken] })
		__setPluginParts(PartOwner, {
			abiVersion: PLUGIN_LOWERING_ABI_VERSION,
			occurrences: [
				{ fieldName: 'declared', Part: DeclaredPart },
				{ fieldName: 'undeclared', Part: UndeclaredPart },
			],
		})

		await using host = createCoreTestHost()
		await host.commit((change) => {
			change.add([MemoryCache, PartOwner])
			change.dependencies.setDefault({ token: CacheToken, provider: MemoryCache })
			return undefined
		})

		const owner = host.require(PartOwner)
		const first = owner.declared.run('ok')
		const second = owner.declared.run('ok')
		expect(first.count).toBe(1)
		expect(second.count).toBe(2)
		expect(first.label).toBe('memory:default')
		expect(first.value).toBe('part:ok')
		// State slot is keyed on the Part's own ownerCtx, distinct from parent Plugin ctx.
		expect(first.ownerCtx).not.toBe(owner.ctx)
		expect(first.ownerCtx).toBe(second.ownerCtx)

		// Part without constructor dependency fails even though parent Plugin declared CacheToken.
		expect(() => owner.undeclared.run('fail')).toThrow(
			/constructor dependency on the owning Plugin or PluginPart/i,
		)
	})

	it('rejects handler.setup without invoking it when ownerCtx.signal is already aborted during drain', async () => {
		let setupCalls = 0
		let drainError: unknown
		const GuardedDecorator = () =>
			pluginMethodDecorator(CacheToken, {
				setup(provider, ownerCtx, method) {
					setupCalls++
					return { label: provider.label, ownerCtx, method }
				},
				invoke(original, state, _provider, _method, ...args) {
					return `${state.label}:${String(original.apply(this, args))}`
				},
			})

		class DrainingTarget extends BasePlugin {
			constructor(private readonly _cache: CacheToken) {
				super()
				void this._cache
			}

			protected override init() {
				return () => {
					expect(this.ctx.signal.aborted).toBe(true)
					try {
						this.neverInitialized('during-drain')
					} catch (error) {
						drainError = error
					}
				}
			}

			@GuardedDecorator()
			neverInitialized(value: string): string {
				return value
			}
		}
		lowerConcrete(DrainingTarget, 'DrainingTarget', { requires: [CacheToken] })

		await using host = createCoreTestHost()
		await host.commit((change) => {
			change.add([MemoryCache, DrainingTarget])
			change.dependencies.setDefault({ token: CacheToken, provider: MemoryCache })
			return undefined
		})

		const raw = host.require(DrainingTarget)
		expect(raw.ctx.signal.aborted).toBe(false)
		await host.remove(DrainingTarget)
		expect(raw.ctx.signal.aborted).toBe(true)

		expect(drainError).toBeInstanceOf(Error)
		expect((drainError as Error).message).toMatch(
			/Generation .* is closed; cannot initialize decorated method neverInitialized/,
		)
		expect(setupCalls).toBe(0)
	})

	it('validates decorator spec and receiver boundaries', () => {
		expect(() => pluginMethodDecorator(CacheToken, {} as never)).toThrow(TypeError)
		expect(() => pluginMethodDecorator(CacheToken, { setup: () => 1 } as never)).toThrow(TypeError)

		const decorator = pluginMethodDecorator(CacheToken, (orig, _dep, _k, ...args) => orig(...args))
		class NonPlugin {
			@decorator
			ping() {
				return 'pong'
			}
		}
		expect(() => new NonPlugin().ping()).toThrow(/requires a BasePlugin or PluginPart instance/i)
	})
})
