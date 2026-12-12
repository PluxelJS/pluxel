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

A standalone handler's successful result determines its output type. Host business commands additionally declare an output schema. Their successful values are checked and copied as JSON inside the plugin's execution scope. Handlers return Better Result. `InputValidationError` carries `issues`, `CommandRejectedError` carries `reason` and optional JSON `details`, and `OutputEncodingError` reports invalid published output. Branch with a failure class's `.is()` or its `_tag`. The execution boundary awaits it and preserves a valid result even when the caller cancels after work has started. Pass `signal` and an absolute `deadlineMs` in the call context to enable cooperative cancellation.

## CLI layout

Omit `cli` to use the command name as its route and derive long options from the input properties. Scalar arrays use repeated options. Nested objects and arrays of structured values accept JSON. The following fields are serializable:

- `routes` provides paths and aliases. The first path appears in help.
- `options` names flags and aliases and can force `format: 'json'`.
- `positionals` lists fields in input order or gives their display names and formats.
- `tail: { mode: 'text' | 'json', key, placeholder? }` consumes the remaining input.

A mount can replace `routes`, `description` or the whole parameter layout in `cli`. An omitted layout inherits the definition. Passing `cli: {}` restores generated flags. Same-name commands coexist under distinct routes. `router.list()` reports the compiled help for active mounts. `router.resolve()` chooses the longest matching route and returns the command with its parsed input. For input already decoded by a carrier, `router.commandAt(route)` looks up an exact route. Unmatched input returns `undefined`. Malformed syntax throws `ArgumentSyntaxError` with a structured `details.reason`. Disposing a binding withdraws only its routes.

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

## Calling an exported command from a CLI

The application composes a public command tree with `defineCommandApi()`. The same contract drives `createCommandEndpoint()`, the `CapnwebCommandApi` and `CapnwebCommandErrors` types, and the SDK build outputs `commands.d.mts` and `commands.json`. Use `vp exec pluxel cmd --contract ./dist/commands.json --help` to inspect the manifest offline. Provide the endpoint and credentials when invoking a method. Each segment of the manifest entry’s `path` is a separate argv token. [Static API and CLI examples](../../docs/plugin-development/commands.md#定义静态业务-api)

In a CLI integration, `createRemoteCommandCli(members, shortcuts?)` from `@pluxel/commands/capnweb` compiles the entries in `manifest.commands`. `list(prefix?)` returns help, and `resolve(argv)` captures a member and its parsed input. Call `await match.invoke(request)` with an authenticated `Request`. Input validation happens before sending. `setShortcuts(next)` replaces resolved shortcut decisions atomically. `updateMembers(next)` rechecks them after a contract change. Read `diagnostics` for unavailable members or incompatible layouts.
