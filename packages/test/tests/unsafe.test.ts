import { BasePlugin, PLUXEL_SPEC, Plugin } from '@pluxel/core'
import { createCoreTestHost } from '@pluxel/core/internal/test'
import { lowerTestReplacement } from '@pluxel/test/unsafe'
import { describe, expect, it } from 'vitest'

@Plugin()
class OriginalPlugin extends BasePlugin {
	readonly revision: string = 'original'
}

class ReplacementPlugin extends OriginalPlugin {
	override readonly revision = 'replacement'
}

lowerTestReplacement(OriginalPlugin, ReplacementPlugin)

@Plugin()
class ForkableOriginalPlugin extends BasePlugin {
	static readonly [PLUXEL_SPEC] = { forkable: true } as const
	readonly revision: string = 'original'
}

class ForkableReplacementPlugin extends ForkableOriginalPlugin {
	override readonly revision = 'replacement'
}

lowerTestReplacement(ForkableOriginalPlugin, ForkableReplacementPlugin, { forkable: true })

describe('@pluxel/test/unsafe', () => {
	it('lowers an explicit test replacement as a new evaluation of the target definition', async () => {
		expect(ReplacementPlugin.definitionAddress()).toEqual(OriginalPlugin.definitionAddress())

		await using host = createCoreTestHost()
		await host.add(OriginalPlugin)
		expect(host.require(OriginalPlugin).revision).toBe('original')

		await host.replaceDefinition(OriginalPlugin, ReplacementPlugin)
		expect(host.require(ReplacementPlugin)).toBeInstanceOf(ReplacementPlugin)
		expect(host.require(ReplacementPlugin).revision).toBe('replacement')
	})

	it('propagates forkable: true from static [PLUXEL_SPEC] onto lowered replacements', async () => {
		await using host = createCoreTestHost()
		const originalEast = ForkableOriginalPlugin.fork('east')
		await host.add(originalEast)
		expect(host.require(originalEast).revision).toBe('original')

		await host.replaceDefinition(ForkableOriginalPlugin, ForkableReplacementPlugin)
		const replacementEast = ForkableReplacementPlugin.fork('east')
		expect(host.require(replacementEast)).toBeInstanceOf(ForkableReplacementPlugin)
		expect(host.require(replacementEast).revision).toBe('replacement')
	})
})
