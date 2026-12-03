import { obj, Type } from '@pluxel/commands/typebox'
import { Result } from '@pluxel/commands'
import type { Perm } from '../permissions/token'
import type { CommandsService, HostCommandCall } from './service'

function probe(
	commands: CommandsService,
	run: HostCommandCall,
	perm: Perm,
	action: Perm.Handle,
	key: Perm.ScopeKey<string>,
) {
	const definition = {
		name: 'forecast',
		description: 'Forecast a city.',
		input: obj({ city: Type.String() }),
		execute: ({ city }: { city: string }) => Result.ok(city),
	}
	// @ts-expect-error Every published member has a declared output schema.
	commands.register(definition)
	// @ts-expect-error The successful wire value must match the output schema.
	commands.register({ ...definition, output: Type.Number() })
	const member = commands.register({ ...definition, output: Type.String() })
	void member.descriptor.outputSchema
	void member.execute({ city: 'Shanghai' })
	// @ts-expect-error Typed handles validate the input's compile-time shape.
	void member.execute({}, run)
	void commands.execute({ node: member.descriptor.node, name: member.name }, {}, run)
	// @ts-expect-error Dynamic lookup requires a node as well as its local member name.
	void commands.execute(member.name, {}, run)
	const { execute, ...contract } = definition
	const call = commands.register({
		...contract,
		output: Type.String(),
		executeAs: (subject, { city }) => Result.ok(subject + city),
	})
	// @ts-expect-error Caller-aware registrations offer no unbound execution handle.
	call.execute({ city: 'Paris' })
	const scoped = perm.protect({ action, scope: { key, fromInput: 'city' }, execute })
	commands.register({ ...contract, output: Type.String(), operation: scoped })
	// @ts-expect-error The operation result has to fit the declared output.
	commands.register({ ...contract, output: Type.Number(), operation: scoped })
	const narrower = perm.protect({
		action,
		execute: ({ city }: { city: 'Shanghai' }) => Result.ok(city),
	})
	// @ts-expect-error The operation must accept every input decoded from the wire schema.
	commands.register({ ...contract, output: Type.String(), operation: narrower })
	// @ts-expect-error Choose one implementation.
	commands.register({ ...definition, output: Type.String(), operation: scoped })
	const fallible = perm.protect({
		action,
		execute: ({ city }: { city: string }): Result<string, 'MISSING'> =>
			city ? Result.ok(city) : Result.err('MISSING'),
	})
	// @ts-expect-error A domain error needs a public command failure mapping.
	commands.register({ ...contract, output: Type.String(), operation: fallible })
	commands.register({
		...contract,
		output: Type.String(),
		operation: fallible,
		mapResult: (r) =>
			r.mapError((reason) => ({ code: 'REJECTED' as const, reason, message: 'Missing city' })),
	})
	// @ts-expect-error The selected resource field must exist on the operation input.
	perm.protect({ action, scope: { key, fromInput: 'unknown' }, execute })
	perm.protect({
		action,
		// @ts-expect-error A string scope cannot select a number field.
		scope: { key, fromInput: 'city' },
		execute: ({ city }: { city: number }) => Result.ok(city),
	})
	perm.protect({
		action,
		// @ts-expect-error A resource must be present on every admitted input.
		scope: { key, fromInput: 'city' },
		execute: ({ city }: { city?: string }) => Result.ok(city),
	})
}
void probe
