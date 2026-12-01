# Command definition and execution

The [public package guide](../README.md) documents standalone commands and argv. [Host integration](../../../engineering/COMMANDS.md) owns business publication, admission and withdrawal.

## Compile once per schema

The command captures its handler, input plan and detached descriptor. A schema identity shares a compiled validator, JSON projection, defaults and codec. Each call clones strict JSON, applies input defaults, validates, then decodes. Decode failures use `INPUT_VALIDATION`. A standalone success preserves its value. Business publication compiles an additional output validator and attaches its schema to the descriptor. A success crosses strict JSON copying and output validation before the owner releases the invocation. Invalid results use `OUTPUT_ENCODING` with local diagnostic details.

The handler returns Better Result. Malformed results and unexpected exceptions produce `INTERNAL`. Each call composes the trusted signal and absolute deadline and releases timers and listeners after settlement. An abort matching this call's cancellation reason becomes `ABORTED` or `TIMEOUT`. A completed business result retains its original meaning.

## Argv binding

A definition snapshots its optional CLI layout. Binding captures a command's descriptor and execute method, chooses routes and the effective layout, then compiles the descriptor used for both help and dispatch. A trie matches longest route prefixes. Conflicts are checked across the full proposed mount before any route is installed. Each entry belongs to a single binding and its disposer. The help list is cached by router revision.

Programmatic calling and argv share the same command input validator. Argv converts tokens to a wire candidate and reports syntax errors at their token. The receiving async operation still performs schema checks, decoding and business authorization.
