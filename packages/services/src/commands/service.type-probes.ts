import { obj, Type } from '@pluxel/commands/typebox'
import { Result } from '@pluxel/commands'
import type { CommandsService, HostCommandCall } from './service'

function probe(commands: CommandsService, trusted: HostCommandCall) {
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
	// @ts-expect-error Host invocation requires a trusted permission context.
	void member.execute({ city: 'Shanghai' })
	// @ts-expect-error Typed handles validate the input's compile-time shape.
	void member.execute({}, trusted)
	void commands.execute({ node: member.descriptor.node, name: member.name }, {}, trusted)
	// @ts-expect-error Dynamic lookup requires a node as well as its local member name.
	void commands.execute(member.name, {}, trusted)
}
void probe
