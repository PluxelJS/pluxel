import { BasePlugin } from '@pluxel/core'
import { TaggedError } from '@pluxel/core/better-result'
import { obj, Type } from '@pluxel/commands/typebox'
import { InputValidationError, Result, type CommandFailure } from '@pluxel/commands'
import type { ArgvInput } from '@pluxel/commands/argv'
import { expectTypeOf } from 'vitest'
import {
	defineCommandContext,
	defineCommands,
	selectCommandExports,
	type CommandsService,
	type HostCommandCall,
} from '../commands'
import { permContext, type Perm } from '../permissions'

declare class Reports extends BasePlugin {}
class MissingProject extends TaggedError('MissingProject')<{
	readonly project: string
	readonly message: string
}> {}
class UnavailableReport extends TaggedError('UnavailableReport')<{ readonly message: string }> {}

const clientContext = defineCommandContext<{ readonly locale: string }>('client.locale')
const commandDefs = defineCommands.plugin(Reports, {
	'project.read': {
		description: 'Read a project.',
		input: obj({
			project: Type.String(),
			limit: Type.Transform(Type.String()).Decode(Number).Encode(String),
		}),
		output: Type.Array(Type.String()),
		cli: { positionals: ['project'] },
		context: { caller: permContext, client: clientContext },
		errors: [MissingProject],
	},
	version: {
		description: 'Get the version.',
		input: obj({}),
		output: Type.Number(),
	},
})

async function probe(commands: CommandsService, caller: Perm.Context) {
	expectTypeOf<NonNullable<HostCommandCall['cli']>['raw']>().toEqualTypeOf<ArgvInput>()
	const context = [permContext.of(caller), clientContext.of({ locale: 'zh' })] as const
	const group = commands.register(commandDefs, {
		'project.read'({ project, limit }, ctx) {
			expectTypeOf(limit).toEqualTypeOf<number>()
			expectTypeOf(ctx.caller).toEqualTypeOf<Perm.Context>()
			expectTypeOf(ctx.client.locale).toEqualTypeOf<string>()
			expectTypeOf(ctx.get(permContext)).toEqualTypeOf<Perm.Context | undefined>()
			expectTypeOf(ctx.signal).toEqualTypeOf<AbortSignal>()
			return project
				? Result.ok([project] as const)
				: Result.err(new MissingProject({ project, message: 'missing' }))
		},
		version: async () => Result.ok(1),
	})
	const member = group['project.read']
	const input = { project: 'A', limit: '4' }
	const result = await member.execute(input, { context })
	expectTypeOf(result).toEqualTypeOf<Result<readonly string[], CommandFailure | MissingProject>>()
	expectTypeOf(await group.version.execute({})).toEqualTypeOf<Result<number, CommandFailure>>()
	expectTypeOf(
		await commands.execute(commandDefs['project.read'], input, { context }),
	).toEqualTypeOf<Result<readonly string[], CommandFailure | MissingProject>>()
	if (result.isErr() && MissingProject.is(result.error))
		expectTypeOf(result.error.project).toEqualTypeOf<string>()
	if (result.isErr() && InputValidationError.is(result.error))
		expectTypeOf(result.error.issues).toEqualTypeOf<InputValidationError['issues']>()

	const command = commandDefs['project.read'].on(Reports.nodeAddress('east'))
	void commands.execute(command, input, { context })
	void commands.execute({ node: member.descriptor.node, name: member.name }, {}, { context })
	void selectCommandExports([{ group: 'report', members: { read: command } }])
	void selectCommandExports([{ group: 'report', members: commandDefs }])

	// @ts-expect-error A static definition with a context mapping needs trusted entries.
	void commands.execute(command, input)
	// @ts-expect-error Providing options alone cannot satisfy a required context.
	void member.execute(input, { deadlineMs: 1 })
	// @ts-expect-error The public input uses the schema's wire type.
	void member.execute({ project: 'A', limit: 4 }, { context })
	// @ts-expect-error The dynamic lookup needs a node and command name.
	void commands.execute('project.read', input, { context })
	// @ts-expect-error Handler success must match the published output.
	commands.register(commandDefs.version, () => Result.ok('version 1'))
	// @ts-expect-error Handler failure must be built-in or declared by this command.
	commands.register(commandDefs.version, () =>
		Result.err(new UnavailableReport({ message: 'busy' })),
	)
	// @ts-expect-error Registering a group requires every handler.
	commands.register(commandDefs, { version: () => Result.ok(1) })
	// @ts-expect-error Registration needs a static definition and a separate implementation.
	commands.register({
		name: 'version',
		description: 'Version',
		input: obj({}),
		output: Type.Number(),
		execute: () => Result.ok(1),
	})

	defineCommands.plugin(Reports, {
		conflict: {
			description: 'Invalid mapping',
			input: obj({}),
			output: Type.Null(),
			// @ts-expect-error Invocation fields are reserved in the command context mapping.
			context: { get: clientContext },
		},
	})
	defineCommands.plugin(Reports, {
		invalid: {
			description: 'Invalid CLI',
			input: obj({ name: Type.String() }),
			output: Type.Null(),
			// @ts-expect-error CLI fields must belong to the wire input.
			cli: { positionals: ['project'] },
		},
	})
	group[Symbol.dispose]()
}
void probe
