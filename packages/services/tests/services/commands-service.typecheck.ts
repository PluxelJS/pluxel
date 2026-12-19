import { BasePlugin, definePluginRef } from '@pluxel/core'
import { Result, TaggedError } from '@pluxel/core/better-result'
import { Type } from '@pluxel/commands/typebox'
import {
	defineCommandSpec,
	defineCallContext,
	definePluginCommands,
	InputValidationError,
	type CallContextEntry,
	type CallContextKey,
	type CommandFailure,
	type Commands,
	type HostCommandCallOptions,
} from '@pluxel/commands/pluxel'
import type { ArgvInput } from '@pluxel/commands/argv'
import { expectTypeOf } from 'vitest'
import { permContext, type Perm } from '@pluxel/services/permissions'

declare class Reports extends BasePlugin {}
const reportsRef = definePluginRef<Reports>()
class MissingProject extends TaggedError('missing_project')<{
	readonly project: string
	readonly message: string
}> {
	override readonly name = 'MissingProject'
	readonly code = 'missing_project'
}
class UnavailableReport extends TaggedError('unavailable_report')<{ readonly message: string }> {
	override readonly name = 'UnavailableReport'
	readonly code = 'unavailable_report'
}

const clientContext = defineCallContext<string, 'client.locale'>('client.locale')
const otherContext = defineCallContext<string, 'other.locale'>('other.locale')
const enriched = defineCallContext<{ id: string; locale: string }>('enriched')
// @ts-expect-error Context keys are invariant in their value type.
const identity: CallContextKey<{ id: string }> = enriched
void identity

const read = defineCommandSpec({
	description: 'Read a project.',
	input: Type.Object({
		project: Type.String(),
		limit: Type.Transform(Type.String()).Decode(Number).Encode(String),
	}),
	output: Type.Array(Type.String()),
	cli: { positionals: ['project'] },
	annotations: { effect: 'read' },
	context: { caller: permContext, client: clientContext },
	errors: [MissingProject],
})
const project = { read }
const specs = {
	project,
	version: defineCommandSpec({
		description: 'Get the version.',
		input: Type.Object({}),
		output: Type.Number(),
		annotations: { effect: 'read' },
	}),
}
const defs = definePluginCommands(reportsRef, specs)

async function probe(commands: Commands, caller: Perm.Context) {
	expectTypeOf<NonNullable<HostCommandCallOptions['cli']>['raw']>().toEqualTypeOf<ArgvInput>()
	const context = [permContext.of(caller), clientContext.of('zh')] as const
	const registration = commands.register(defs, {
		project: {
			read({ project, limit }, ctx) {
				expectTypeOf(limit).toEqualTypeOf<number>()
				expectTypeOf(ctx.caller).toEqualTypeOf<Perm.Context>()
				expectTypeOf(ctx.client).toEqualTypeOf<string>()
				expectTypeOf(ctx.get(permContext)).toEqualTypeOf<Perm.Context | undefined>()
				expectTypeOf(ctx.signal).toEqualTypeOf<AbortSignal>()
				return project
					? Result.ok([project] as const)
					: Result.err(new MissingProject({ project, message: 'missing' }))
			},
		},
		version: async () => Result.ok(1),
	})
	expectTypeOf(registration).toEqualTypeOf<Disposable>()
	const nested = commands.register(defs.project, {
		read: ({ project }, ctx) => Result.ok([project, ctx.client]),
	})
	expectTypeOf(nested).toEqualTypeOf<Disposable>()

	const command = defs.project.read
	const input = { project: 'A', limit: '4' }
	const result = await commands.execute(command, input, { context })
	expectTypeOf(result).toEqualTypeOf<Result<readonly string[], CommandFailure | MissingProject>>()
	expectTypeOf(await commands.execute(defs.version, {})).toEqualTypeOf<
		Result<number, CommandFailure>
	>()
	if (result.isErr() && MissingProject.is(result.error))
		expectTypeOf(result.error.project).toEqualTypeOf<string>()
	if (result.isErr() && InputValidationError.is(result.error))
		expectTypeOf(result.error.issues).toEqualTypeOf<InputValidationError['issues']>()
	void commands.execute({ definition: command.definition, name: command.name }, input, { context })

	const extra: readonly CallContextEntry[] = []
	void commands.execute(command, input, { context: [context[1], ...extra, context[0]] })
	void commands.execute(command, input, { context: [context[1], context[0]] })

	// @ts-expect-error MissingCallContexts identifies caller and client.
	void commands.execute(command, input, { context: [] })
	// @ts-expect-error MissingCallContexts identifies client.
	void commands.execute(command, input, { context: [context[0]] })
	// @ts-expect-error A key with the same value type and a different name is insufficient.
	void commands.execute(command, input, { context: [context[0], otherContext.of('zh')] })
	// @ts-expect-error The reused array needs an as const tuple.
	void commands.execute(command, input, { context: extra })
	const one = Math.random() < 0.5 ? context[0] : context[1]
	// @ts-expect-error A union does not guarantee either key.
	void commands.execute(command, input, { context: [one] })
	// @ts-expect-error Required contexts require invocation options.
	void commands.execute(command, input)
	// @ts-expect-error Invocation options must supply the required context entries.
	void commands.execute(command, input, { signal: AbortSignal.timeout(1) })
	// @ts-expect-error deadlineMs is removed; pass an AbortSignal instead.
	void commands.execute(defs.version, {}, { deadlineMs: 1 })
	// @ts-expect-error The public input uses the schema's wire type.
	void commands.execute(command, { project: 'A', limit: 4 }, { context })
	// @ts-expect-error Dynamic lookup requires a definition and a command name.
	void commands.execute('project.read', input, { context })
	// @ts-expect-error Handler success must match the published output.
	commands.register(defs.version, () => Result.ok('version 1'))
	// @ts-expect-error Handler failure must be built-in or declared by this command.
	commands.register(defs.version, () => Result.err(new UnavailableReport({ message: 'busy' })))
	// @ts-expect-error Registering a group requires every handler.
	commands.register(defs, { version: () => Result.ok(1) })
	// @ts-expect-error Registration needs a spec or definition and a separate implementation.
	commands.register({
		name: 'version',
		description: 'Version',
		input: Type.Object({}),
		output: Type.Number(),
	})

	defineCommandSpec({
		description: 'Invalid mapping',
		input: Type.Object({}),
		output: Type.Null(),
		annotations: { effect: 'read' },
		// @ts-expect-error Invocation fields are reserved.
		context: { get: clientContext },
	})
	defineCommandSpec({
		description: 'Invalid CLI',
		input: Type.Object({ name: Type.String() }),
		output: Type.Null(),
		annotations: { effect: 'read' },
		// @ts-expect-error CLI fields must belong to the wire input.
		cli: { positionals: ['project'] },
	})
	defineCommandSpec({
		description: 'Invalid read idempotent',
		input: Type.Object({}),
		output: Type.Null(),
		// @ts-expect-error Read commands cannot declare idempotent.
		annotations: { effect: 'read', idempotent: true },
	})
	// @ts-expect-error Published commands require annotations.effect.
	defineCommandSpec({
		description: 'Missing effect',
		input: Type.Object({}),
		output: Type.Null(),
	})
	// @ts-expect-error No argument still requires an explicit schema.
	defineCommandSpec({
		description: 'Missing input',
		output: Type.Null(),
		annotations: { effect: 'read' },
	})
	// @ts-expect-error No return value still requires an explicit schema.
	defineCommandSpec({
		description: 'Missing output',
		input: Type.Object({}),
		annotations: { effect: 'read' },
	})
	registration[Symbol.dispose]()
	nested[Symbol.dispose]()
}
void probe
