import { describe, expect, it, vi } from 'vitest'
import { BasePlugin, definePrebuild, Plugin, type HostRuntime } from '../src'
import { createCoreContextHost } from '../src/host'
import {
	__bindApplicationPrebuild,
	__decodePrebuildPayload,
	__readApplicationPrebuild,
} from '../src/toolchain'

describe('ctx.runtime and definePrebuild', () => {
	it('provides default node/open runtime and zero-cost undefined prebuild lookup', () => {
		const key = definePrebuild({
			id: '@acme/demo/table',
			parse(raw) {
				if (!raw || typeof raw !== 'object' || !('version' in raw)) {
					throw new TypeError('Invalid demo prebuild table')
				}
				return Object.freeze({ version: Number((raw as { version: unknown }).version) })
			},
		})

		const host = createCoreContextHost()
		const root = host.createRoot()
		const scope = host.createScope(root, 'plugin-scope')
		const child = host.createChild(scope, 'part-child')

		expect(root.runtime).toEqual({ target: 'node', catalog: 'open' })
		expect(Object.isFrozen(root.runtime)).toBe(true)
		expect(scope.runtime).toBe(root.runtime)
		expect(child.runtime).toBe(root.runtime)
		expect(root.prebuild(key)).toBeUndefined()
		expect(scope.prebuild(key)).toBeUndefined()
		expect(child.prebuild(key)).toBeUndefined()
	})

	it('validates runtime shape and caches parsed prebuild artifacts once per root', () => {
		const parseSpy = vi.fn((raw: unknown) => {
			if (!Array.isArray(raw) || !raw.every((x) => typeof x === 'string')) {
				throw new TypeError('Expected string array')
			}
			return Object.freeze([...raw])
		})
		const lexiconKey = definePrebuild<readonly string[]>({
			id: '@acme/nlp/lexicon',
			parse: parseSpy,
		})

		expect(() =>
			createCoreContextHost({
				runtime: { target: 'deno', catalog: 'fixed' } as unknown as HostRuntime,
			}),
		).toThrow(/target must be one of node, embedded, or cloudflare/)
		expect(() =>
			createCoreContextHost({
				runtime: { target: 'cloudflare', catalog: 'dynamic' } as unknown as HostRuntime,
			}),
		).toThrow(/catalog must be fixed or open/)

		const host = createCoreContextHost({
			runtime: { target: 'cloudflare', catalog: 'fixed' },
			rawPrebuild: { '@acme/nlp/lexicon': ['alpha', 'beta'] },
		})

		const rootA = host.createRoot('a')
		const scopeA = host.createScope(rootA, 'scope-a')
		expect(rootA.runtime).toEqual({ target: 'cloudflare', catalog: 'fixed' })
		expect(parseSpy).not.toHaveBeenCalled()

		const value1 = rootA.prebuild(lexiconKey)
		const value2 = scopeA.prebuild(lexiconKey)
		expect(value1).toEqual(['alpha', 'beta'])
		expect(value2).toBe(value1)
		expect(parseSpy).toHaveBeenCalledTimes(1)

		// Second independent root validates and caches independently
		const rootB = host.createRoot('b')
		expect(rootB.prebuild(lexiconKey)).toEqual(['alpha', 'beta'])
		expect(parseSpy).toHaveBeenCalledTimes(2)
	})

	it('prefers explicit prebuild entries over compiler rawPrebuild and rejects invalid keys or duplicates', () => {
		const key = definePrebuild<number>({
			id: '@acme/math/seed',
			parse(raw) {
				if (typeof raw !== 'number' || !Number.isFinite(raw))
					throw new TypeError('Expected finite number')
				return raw
			},
		})
		const duplicateSameId = definePrebuild<number>({
			id: '@acme/math/seed',
			parse: (raw) => Number(raw),
		})

		expect(() => key.entry(Number.NaN)).toThrow(/Expected finite number/)
		expect(() =>
			createCoreContextHost({
				prebuild: [key.entry(1), key.entry(2)],
			}),
		).toThrow(/duplicate PrebuildKey/)

		const root = createCoreContextHost({
			rawPrebuild: { '@acme/math/seed': 10 },
			prebuild: [key.entry(42)],
		}).createRoot()

		expect(root.prebuild(key)).toBe(42)
		expect(() => root.prebuild(duplicateSameId)).toThrow(/Conflicting PrebuildKey definitions/)
		expect(() => root.prebuild({} as never)).toThrow(/Expected a PrebuildKey/)
	})

	it('binds and reads application prebuild artifacts via toolchain ABI', () => {
		@Plugin()
		class Sample extends BasePlugin {}
		void Sample

		const factory = () => ({})
		expect(__readApplicationPrebuild(factory)).toBeUndefined()
		const bound = __bindApplicationPrebuild(factory, { '@acme/test/key': { ok: true } })
		expect(bound).toBe(factory)
		expect(__readApplicationPrebuild(factory)).toEqual({ '@acme/test/key': { ok: true } })
	})

	it('decodes per-key JSON payloads strictly lazily and skips parsing overridden or unread keys', () => {
		const activeKey = definePrebuild<{ readonly count: number }>({
			id: '@acme/lazy/active',
			parse(raw) {
				if (
					!raw ||
					typeof raw !== 'object' ||
					typeof (raw as { count?: unknown }).count !== 'number'
				) {
					throw new TypeError('Invalid active payload')
				}
				return Object.freeze({ count: (raw as { count: number }).count })
			},
		})
		const overriddenKey = definePrebuild<string>({
			id: '@acme/lazy/overridden',
			parse: (raw) => String(raw),
		})
		const brokenUnusedKey = definePrebuild<unknown>({
			id: '@acme/lazy/broken-unused',
			parse: (raw) => raw,
		})

		expect(__decodePrebuildPayload('')).toBeUndefined()
		expect(__decodePrebuildPayload({})).toBeUndefined()

		// Notice `overridden` and `broken-unused` contain invalid JSON; neither should be parsed
		// unless read without an explicit override!
		const encoded = __decodePrebuildPayload({
			[activeKey.id]: JSON.stringify({ count: 9 }),
			[overriddenKey.id]: '{not-valid-json',
			[brokenUnusedKey.id]: '{also-not-valid-json',
		})
		expect(encoded).toBeDefined()

		const factory = () => ({})
		__bindApplicationPrebuild(factory, encoded)
		expect(__readApplicationPrebuild(factory)).toBe(encoded)

		const root = createCoreContextHost({
			rawPrebuild: encoded,
			prebuild: [overriddenKey.entry('explicit-override')],
		}).createRoot()

		expect(root.prebuild(activeKey)).toEqual({ count: 9 })
		expect(root.prebuild(overriddenKey)).toBe('explicit-override')
		// Reading the broken key fails closed on demand
		expect(() => root.prebuild(brokenUnusedKey)).toThrow(SyntaxError)
	})
})
