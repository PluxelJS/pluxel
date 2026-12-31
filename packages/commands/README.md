# @pluxel/commands

Define a command once and mount it wherever a program accepts argv. Plugins use `@pluxel/commands/pluxel` for Host commands. It provides `defineCommandSpec`, `definePluginCommands`, and the `Commands` service. Agent scripts borrow it through `@pluxel/commands/control`. [Plugin commands](../../docs/plugin-development/commands.md)

```ts
import { defineCommand, Result } from '@pluxel/commands'
import { createArgvRouter } from '@pluxel/commands/argv'
import { Type } from '@pluxel/commands/typebox'

const echo = defineCommand({
	name: 'echo',
	description: 'Return the input text.',
	input: Type.Object({ text: Type.String() }),
	cli: { tail: { mode: 'text', key: 'text' } },
	execute: ({ text }) => Result.ok(text),
})

const router = createArgvRouter()
using mount = router.bind(echo, { routes: ['text echo'] })
const matched = router.resolve('text echo hello world')
if (!matched) throw new Error('Unknown command route')
const res = await matched.command.execute(matched.candidate)
if (res.isErr()) throw res.error
console.log(res.value)
```

## Calling a command

`echo.execute({ text: 'hello' })` accepts typed wire input. The kernel clones strict JSON, applies schema defaults, validates the object and decodes TypeBox transforms before calling the handler. Object fields are closed by default. Set `additionalProperties: true` to allow extra fields and `Type.Optional()` for optional fields. Omit optional fields to use defaults. JSON inputs and outputs reject explicit `undefined` values.

A standalone handler's successful result determines its output type. Host business commands additionally declare an output schema. Their successful values are checked and copied as JSON inside the plugin's execution scope. Handlers return Better Result. `InputValidationError` carries `issues`, `CommandRejectedError` carries `reason` and optional JSON `details`, and `OutputEncodingError` reports invalid published output. Branch with a failure class's `.is()` or its `_tag`. The execution boundary awaits it and preserves a valid result even when the caller cancels after work has started. Pass `signal` (including `AbortSignal.timeout(ms)` for deadlines) in the call context to enable cooperative cancellation.

## CLI layout

Omit `cli` to use the command name as its route and derive long options from the input properties. Scalar arrays use repeated options. Nested objects and arrays of structured values accept JSON. The following fields are serializable:

- `routes` provides paths and aliases. The first path appears in help.
- `options` names flags and aliases and can force `format: 'json'`.
- `positionals` lists fields in input order or gives their display names and formats.
- `tail: { mode: 'text' | 'json', key, placeholder? }` consumes the remaining input.

A mount can replace `routes`, `description` or the whole parameter layout in `cli`. An omitted layout inherits the definition. Passing `cli: {}` restores generated flags. Same-name commands coexist under distinct routes. `router.list()` reports the compiled help for active mounts. `router.resolve()` chooses the longest matching route and returns the command with its parsed input. For input already decoded by a carrier, `router.commandAt(route)` looks up an exact route. Unmatched input returns `undefined`. Malformed syntax throws `ArgumentSyntaxError` with a structured `details.reason`. Disposing a binding withdraws only its routes.

### Admitting a route before parsing its arguments

A carrier that owns authorization and cancellation can bind a descriptor to its own target. Use `compileCommandInput({ name, description, input, cli })` for a local decoder. To project a published command, use `describeCommand(definition)` from `@pluxel/commands/pluxel` and submit the wire candidate to `Commands.execute()` with trusted call context.

```ts no-twoslash
import { ArgvRoutes } from '@pluxel/commands/argv'
import { compileCommandInput } from '@pluxel/commands'
import { Type } from '@pluxel/commands/typebox'

const plan = compileCommandInput({
	name: 'hello',
	description: 'Greet someone',
	input: Type.Object({ who: Type.String() }),
	cli: { positionals: ['who'] },
})
const routes = new ArgvRoutes<typeof plan>()
using binding = routes.bind(plan.descriptor, plan)
const hit = routes.match('hello @A B', [{ start: 6, end: 10 }])
if (hit && mayRun(hit.target)) {
	const decoded = hit.target.decode(hit.parse())
	if (decoded.isOk()) greet(decoded.value.who)
}
```

Literal spans are sorted, disjoint UTF-16 ranges. Quoting, escapes and spaces inside a range are preserved. The original text is available as `hit.raw`. Use `routes.lookup(route)` for an exact path with structured input. For queued structured input, `snapshotCommandInput(value)` from `@pluxel/commands` returns a Result containing a detached immutable JSON value or an input failure. The decoder still applies the command schema after authorization. Disposing a binding stops new matches. Check the target's lifetime before running any queued match.

## Parsing text with Parsebox

A string input can decode a small text grammar such as `level >= 3` with `Type.Transform()` and `@sinclair/parsebox`.

```ts no-twoslash
import { Runtime } from '@sinclair/parsebox'
import { defineCommand, Result } from '@pluxel/commands'
import { Type } from '@pluxel/commands/typebox'

const filterGrammar = new Runtime.Module({
	Filter: Runtime.Tuple(
		[Runtime.Const('level'), Runtime.Const('>='), Runtime.Integer()],
		([, , threshold]) => Number(threshold),
	),
})

const filter = Type.Transform(Type.String())
	.Decode((source) => {
		const parsed = filterGrammar.Parse('Filter', source.endsWith('\n') ? source : `${source}\n`)
		if (parsed.length !== 2 || parsed[1].trim()) throw new Error('Invalid filter syntax')
		return { threshold: parsed[0] }
	})
	.Encode((value) => `level >= ${value.threshold}`)

export const searchPlayers = defineCommand({
	name: 'players.search',
	description: 'Filter players by level.',
	input: Type.Object({ filter }),
	execute({ filter }) {
		return Result.ok({ minLevel: filter.threshold })
	},
})
```

Invalid text returns `InputValidationError`.

## Calling exported commands over Cap’n Web

The application composes a public command API with `defineCommandApi()` and compiles a transport-agnostic `createCommandGateway(appApi, { catalog })`. `@pluxel/commands/capnweb` mounts `openCapnwebSession(gateway, directory, options)` with a single `invoke(path, input)` RPC method plus optional orthogonal `catalog.{search, get, manifest, declarations}`, and provides the zero-overhead `createCommandClient<typeof appApi>(session)` helper. Remote peers that install only `capnweb` can pull self-contained TypeScript declarations directly via `await rpc.catalog.declarations()`. [Public API and gateway examples](../../docs/plugin-development/commands.md#定义静态业务-api-与-commandgateway)

In a programmatic CLI integration, `createRemoteCommandCli(members, options?)` from `@pluxel/commands/capnweb` compiles the entries in `manifest.commands`. `help(route?)` returns help, and `resolve(argv)` matches a member or shortcut route and validates its parsed input before calling `await match.invoke(connection)` over `rpc.invoke(path, candidate)`. Read `diagnostics` for unavailable shortcuts when resolving against a live subset.
