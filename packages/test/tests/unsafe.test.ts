import { BasePlugin, Plugin } from '@pluxel/core'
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

describe('@pluxel/test/unsafe', () => {
	it('lowers an explicit test replacement as a new evaluation of the target definition', async () => {
		expect(ReplacementPlugin.address()).toEqual(OriginalPlugin.address())

		await using host = createCoreTestHost()
		await host.add(OriginalPlugin.nodeAddress())
		expect(host.require(OriginalPlugin.nodeAddress()).revision).toBe('original')

		await host.replaceDefinition(OriginalPlugin, ReplacementPlugin)
		expect(host.require(ReplacementPlugin.nodeAddress())).toBeInstanceOf(ReplacementPlugin)
		expect(host.require(ReplacementPlugin.nodeAddress()).revision).toBe('replacement')
	})
})
