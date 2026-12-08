import { CONFIG_SCHEMA, secret, type PluginConstructor } from '@pluxel/core'
import * as v from 'valibot'
import { defineHostApplication } from './node-application'
import { fromEnv, fromFile, fromSecret, plugin } from './bindings'

const schema = v.object({
	enabled: v.optional(v.boolean(), false),
	nested: v.object({ count: v.number() }),
	bots: v.record(v.string(), v.object({ token: v.optional(secret(v.string())) })),
	credentials: secret(v.object({ id: v.string(), key: v.string() })),
	backend: v.variant('type', [
		v.object({ type: v.literal('local'), path: v.string() }),
		v.object({ type: v.literal('remote'), password: secret(v.string()) }),
	]),
})
declare const Worker: PluginConstructor & { readonly [CONFIG_SCHEMA]: typeof schema }

defineHostApplication(() => ({
	plugins: [
		plugin(Worker, {
			config: [
				fromFile('config.json'),
				{
					enabled: fromEnv('ENABLED'),
					nested: { count: 2 },
					bots: { support: { token: fromSecret('fixture') } },
					credentials: fromSecret({ id: 'id', key: 'key' }),
					backend: { type: 'remote', password: fromFile('password') },
				},
			],
			forks: { europe: { config: { bots: { ops: { token: fromEnv('BOT') } } } } },
		}),
	],
}))

// @ts-expect-error Unknown config field.
plugin(Worker, { config: { typo: 1 } })
// @ts-expect-error Literal credential.
plugin(Worker, { config: { bots: { support: { token: 'literal' } } } })
// @ts-expect-error Forks enforce the same contract.
plugin(Worker, { forks: { europe: { config: { credentials: { id: 'id', key: 'key' } } } } })
// @ts-expect-error An atomic credential cannot be bound piecemeal.
plugin(Worker, { config: { credentials: { id: fromEnv('ID'), key: fromEnv('KEY') } } })
// @ts-expect-error The inner input type is checked.
plugin(Worker, { config: { bots: { support: { token: fromSecret(1) } } } })
// @ts-expect-error Bare node objects are not declarations.
defineHostApplication(() => ({ plugins: [{ plugin: Worker }] }))
