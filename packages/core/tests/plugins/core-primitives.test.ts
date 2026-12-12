import { describe, expect, it } from 'vitest'
import { defineCallContext } from '../../src/index'
import { isCallContextKey, readCallContextEntry } from '../../src/internal'
import { ForbiddenError, TaggedError } from '../../src/better-result'
import { isCompatibleWithHostTarget, parsePluginTargets } from '../../src/plugin-targets'

describe('defineCallContext', () => {
	it('issues unforgeable entries, validates values, and rejects unknown options', () => {
		expect(() => defineCallContext('')).toThrow(TypeError)
		expect(() => defineCallContext(' padded ')).toThrow(TypeError)
		expect(() =>
			defineCallContext('auth.user', { mapErrors: (): undefined => undefined } as never),
		).toThrow(TypeError)

		let valid = true
		const userCtx = defineCallContext<string>('auth.user', {
			validate(value) {
				if (!valid || typeof value !== 'string' || !value) {
					throw new TypeError('invalid user')
				}
			},
		})
		expect(isCallContextKey(userCtx)).toBe(true)
		expect(isCallContextKey({ name: 'auth.user', of: () => ({}) })).toBe(false)

		const entry = userCtx.of('alice')
		expect(Object.isFrozen(entry)).toBe(true)
		expect(readCallContextEntry(entry)).toMatchObject({ key: userCtx, value: 'alice' })
		expect(() => readCallContextEntry({} as never)).toThrow(TypeError)

		valid = false
		expect(() => readCallContextEntry(entry)).toThrow(TypeError)
	})
})

describe('ForbiddenError', () => {
	it('exposes stable tag/code and structural cross-realm checks', () => {
		const error = new ForbiddenError({ message: 'Not allowed', retryable: false })
		expect(error._tag).toBe('ForbiddenError')
		expect(error.name).toBe('ForbiddenError')
		expect(error.code).toBe('forbidden')
		expect(error.retryable).toBe(false)
		expect(ForbiddenError.is(error)).toBe(true)
		class ForeignForbidden extends TaggedError('ForbiddenError')<{
			readonly message: string
			readonly retryable?: boolean | undefined
		}> {}
		expect(ForbiddenError.is(new ForeignForbidden({ message: 'No', retryable: undefined }))).toBe(
			true,
		)
		expect(ForbiddenError.is({ _tag: 'ForbiddenError', message: 'No' })).toBe(false)
		expect(
			ForbiddenError.is(new ForeignForbidden({ message: 'No', retryable: 'yes' as never })),
		).toBe(false)
	})
})

describe('parsePluginTargets', () => {
	it('freezes a defensive copy and validates target lists', () => {
		expect(parsePluginTargets(undefined)).toBeUndefined()
		const input = ['node', 'cloudflare']
		const parsed = parsePluginTargets(input)
		expect(parsed).toEqual(['node', 'cloudflare'])
		expect(Object.isFrozen(parsed)).toBe(true)
		input.push('embedded')
		expect(parsed).toEqual(['node', 'cloudflare'])

		expect(isCompatibleWithHostTarget(undefined, 'embedded')).toBe(true)
		expect(isCompatibleWithHostTarget(parsed, 'node')).toBe(true)
		expect(isCompatibleWithHostTarget(parsed, 'embedded')).toBe(false)

		expect(() => parsePluginTargets([])).toThrow(TypeError)
		expect(() => parsePluginTargets(['node', 'node'])).toThrow(TypeError)
		expect(() => parsePluginTargets(['deno'])).toThrow(TypeError)
		expect(() => parsePluginTargets(Array(1))).toThrow(TypeError)
	})
})
