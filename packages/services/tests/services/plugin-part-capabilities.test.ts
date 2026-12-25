import { ElysiaApp } from '@pluxel/services/elysia'
import { Commands, defineCommandSpec, definePluginCommands } from '@pluxel/commands/pluxel'
import { Result } from '@pluxel/core/better-result'
import { Type } from '@pluxel/commands/typebox'
import { definePluginRef, pluginDefinitionIndexKey } from '@pluxel/core'
import { createServiceInternalTestHost } from '@pluxel/services/internal/test'
import { BasePlugin, Plugin, PluginPart } from '@pluxel/core/internal/test'
import * as v from 'valibot'
import { describe, expect, it } from 'vitest'
import { Elysia } from 'elysia'
import { pluginConfigPresentation } from '@pluxel/services/management/internal/test'
import { requirePluginHostCoordinator } from '@pluxel/host/internal'

let partCommands: unknown
let repeatedPartCommands: unknown
let ownerCommands: unknown
let partElysia: unknown
let repeatedPartElysia: unknown
let ownerElysia: unknown

class CapabilityPart extends PluginPart<CapabilityOwner> {
	protected override init() {
		partCommands = this.ctx.service(Commands)
		repeatedPartCommands = this.ctx.service(Commands)
		partElysia = this.ctx.service(ElysiaApp)
		repeatedPartElysia = this.ctx.service(ElysiaApp)
		this.ctx.service(Commands).register(capabilityCommands.part.capability, {
			read: () => Result.ok({ value: 'part' }),
			dispose: () => Result.ok(null),
		})
		this.ctx.service(Commands).register(capabilityCommands.part.owned, {
			description: () => Result.ok('owned Part'),
		})
		this.ctx.service(ElysiaApp).get('/part-capability', () => 'part-route')
	}
}

@Plugin({ displayName: 'PluginPart capability owner' })
class CapabilityOwner extends BasePlugin {
	readonly capability = this.$use.part(CapabilityPart)

	override init() {
		ownerCommands = this.ctx.service(Commands)
		ownerElysia = this.ctx.service(ElysiaApp)
	}
}

const partSpecs = {
	read: defineCommandSpec({
		description: 'Read a value registered by a reusable PluginPart.',
		input: Type.Object({}),
		output: Type.Object({ value: Type.String() }),
		annotations: { effect: 'read' },
	}),
	dispose: defineCommandSpec({
		description: 'Use an ordinary command whose name is dispose.',
		input: Type.Object({}),
		output: Type.Null(),
		annotations: { effect: 'read' },
	}),
}
const capabilityOwnerRef = definePluginRef<CapabilityOwner>()
const capabilityCommands = definePluginCommands(capabilityOwnerRef, {
	part: {
		capability: partSpecs,
		owned: {
			description: defineCommandSpec({
				description: 'Read a value from a Plugin-owned subtree.',
				input: Type.Object({}),
				output: Type.String(),
				annotations: { effect: 'read' },
			}),
		},
	},
})

const PartConfig = v.object({ size: v.optional(v.number(), 10) })
const OwnerConfig = v.object({ enabled: v.optional(v.boolean(), true) })

class ConfiguredPart extends PluginPart<ConfiguredOwner> {
	declare static readonly $spec: typeof PartConfig
	readonly config = this.$use.config(PartConfig)
}

@Plugin({ displayName: 'Configured PluginPart owner' })
class ConfiguredOwner extends BasePlugin {
	declare static readonly $spec: {
		readonly config: typeof OwnerConfig
		readonly parts: { readonly configured: typeof ConfiguredPart }
	}
	readonly configured = this.$use.part(ConfiguredPart)
	readonly config = this.$use.config(OwnerConfig)
}

describe('PluginPart runtime capabilities', () => {
	it('binds lightweight owner views, shares backends and revokes Part resources with the Plugin', async () => {
		partCommands = undefined
		repeatedPartCommands = undefined
		ownerCommands = undefined
		partElysia = undefined
		repeatedPartElysia = undefined
		ownerElysia = undefined

		{
			await using host = await createServiceInternalTestHost({ workbench: true })

			await host.start(CapabilityOwner)
			expect(partCommands).toBe(repeatedPartCommands)
			expect(partCommands).not.toBe(ownerCommands)
			expect(partElysia).toBe(repeatedPartElysia)
			expect(partElysia).toBe(ownerElysia)
			expect(partElysia).toBeInstanceOf(Elysia)
			expect('ctx' in (partCommands as object)).toBe(false)
			const captured = host.commands.capture(capabilityCommands.part.capability.read).unwrap()
			expect(captured.current).toBe(true)
			await expect(captured.execute({})).resolves.toEqual(Result.ok({ value: 'part' }))
			await expect(
				host.commands.execute(capabilityCommands.part.capability.read, {}),
			).resolves.toEqual(Result.ok({ value: 'part' }))

			expect(await host.commands.execute(capabilityCommands.part.capability.dispose, {})).toEqual(
				Result.ok(null),
			)
			expect(await host.commands.execute(capabilityCommands.part.owned.description, {})).toEqual(
				Result.ok('owned Part'),
			)
			const mounted = await host.http.fetch(new Request('http://local/part-capability'))
			expect(await mounted.text()).toBe('part-route')

			await host.commit((change) => change.catalog.remove(CapabilityOwner))
			expect(
				host.commands.snapshot().descriptors.some(({ name }) => name === 'part.capability.read'),
			).toBe(false)
			const removed = await host.http.fetch(new Request('http://local/part-capability'))
			expect(removed.status).toBe(404)
		}
	})

	it('projects owner and Part schemas as Workbench sections under one config owner', async () => {
		{
			await using host = await createServiceInternalTestHost({ workbench: false })

			await host.start(ConfiguredOwner)
			const address = ConfiguredOwner.nodeAddress()
			const definition = requirePluginHostCoordinator(host.ctx)
				.catalogSnapshot()
				.byDefinition.get(pluginDefinitionIndexKey(address.definition))?.candidate
				.declaration.config
			expect(definition).toMatchObject({
				owner: { fieldName: 'config' },
				parts: [{ path: ['configured'], declaration: { fieldName: 'config' } }],
			})
			expect(definition?.owner?.source).toContain('v.object')
			expect(definition?.parts[0]?.declaration?.source).toContain('v.object')
			await expect(pluginConfigPresentation(host.ctx, address)).resolves.toMatchObject({
				ok: true,
				plan: {
					version: 3,
					sections: [
						{ path: [], fieldName: 'config', fields: [{ name: 'enabled', kind: 'boolean' }] },
						{
							path: ['configured'],
							fieldName: 'config',
							fields: [{ name: 'size', kind: 'number' }],
						},
					],
				},
			})
		}
	})
})
