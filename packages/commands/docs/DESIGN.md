# Command definition and execution

The [public package guide](../README.md) documents standalone commands and argv. [Host integration](../../../engineering/COMMANDS.md) owns business publication, admission and withdrawal.

## Compile once per schema

The command captures its handler, input plan and detached descriptor. A schema identity shares a compiled validator, JSON projection, defaults and codec. Each call clones strict JSON, applies input defaults, validates, then decodes. Decode failures return `InputValidationError`. A standalone success preserves its value. Business publication compiles an additional output validator and attaches its schema to the descriptor. A success crosses strict JSON copying and output validation before the owner releases the invocation. Output encoding failures return `OutputEncodingError` with local diagnostics.

The handler returns Better Result. Published commands preserve declared domain error instances and automatically record their sorted tags as `errorReasons`. Malformed results and unexpected exceptions produce `InternalCommandError`. Cooperative cancellation and timeouts use standard `AbortSignal` (including `AbortSignal.timeout(ms)`), mapping cancellation reasons and native abort wrappers to `AbortedError` or `TimeoutError`. A completed business result retains its original meaning.

## Argv binding

A definition snapshots its optional CLI layout. Binding captures a command's descriptor and execute method, chooses routes and the effective layout, then compiles the descriptor used for both help and dispatch. A trie matches longest route prefixes. Conflicts are checked across the full proposed mount before any route is installed. Each entry belongs to a single binding and its disposer. The default layout is cached by immutable descriptor identity. Overrides compile independently. Changes invalidate the router's help list. Route matching and structured arguments consume tokens incrementally. A text tail reads the remaining source without lexing it.

Programmatic calling and argv share the same command input validator. Argv converts tokens to a wire candidate and reports syntax errors at their token. A carrier can use `ArgvRoutes.match()` to select a target, enforce admission and only then call `parse()`. An admitted match retains its original target, so the carrier owns withdrawal checks before execution. The standalone router resolves both steps together. The local `compileCommandInput()` entry shares validation and decoding with `defineCommand()`. A published command takes the wire candidate directly through Host execution. The compiler records the presence of codecs and defaults so schemas without defaults skip the second JSON traversal. Invalid configuration throws `CommandConfigError` when compiling definitions or mounts. Invalid token syntax throws `ArgumentSyntaxError` when resolving a route. The remote CLI applies the published JSON validator before opening a transport.
