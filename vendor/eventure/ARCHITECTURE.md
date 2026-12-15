# Eventure Architecture

This file is a compact reading guide for humans and LLM agents.

## Read Order

1. `src/types.ts` - public type vocabulary: event descriptors, listeners, results, positions, options.
2. `src/eventified.ts` - multi-event emitter storage, registration, emit/query/result APIs.
3. `src/channel.ts` - single-event variant with the same registration and emit model.
4. `src/eventureScope.ts` and `src/channelScope.ts` - fluent `when(...).at(...).once(...)` / `at(...).when(...).many(...)` registration scopes.
5. `src/ext/*` - optional execution modes built over listener arrays: `chain`, `emitAll`, `fire`, `waitFor`, `waterfall`, limited listeners.
6. `src/core/listener.ts` and `src/core/registration.ts` - low-level helpers shared by the public classes.

## Core Boundaries

- `eventified.ts` and `channel.ts` own listener storage and the hot `emit` loops.
- Named events keep one Map entry per active key. Each entry owns a copy-on-write listener array and the corresponding unsubscribe handles. Channels keep the same information directly. A single registration uses one handle and allocates a handle array when a second occurrence joins.
- A dispatch snapshot only retains listener functions. Both emitters keep the backing array private so its indices stay aligned with the subscription handles. Callers and subclasses can reorder a copy from `listeners()`. Removing an occurrence detaches its handle from the container before notifying its lifetime observers.
- Scope files are registration-only. They must not add work to the emit path.
- `src/core/listener.ts` owns listener metadata symbols, listener wrapping, thenable adoption, sync error policy, and immutable listener-array writes.
- `src/core/registration.ts` owns listener insertion positions, max-listener normalization, unsubscribe handles, dispose support, and `AbortSignal` binding.

## Performance Rules

- Listener arrays store functions only. Do not store records in the emit path.
- Each `emit` reads its snapshot once. A channel with one listener calls it directly and returns the snapshot count of one. The one-argument path calls each listener directly with the payload. Other arities spread the arguments. Both loops call the listener as a standalone function.
- For multiple listeners the synchronous error boundary surrounds the traversal. Each call advances its own cursor before invoking a listener, so a handled error resumes at the next entry in that snapshot. A throwing error handler aborts the dispatch.
- Fluent scopes can allocate because they are registration-side API objects.
- Keep new shared helpers out of `emit` unless a benchmark proves the call boundary is free or beneficial.

Limited listeners share their invocation quota between direct calls and result-aware dispatch. Result-aware dispatch can distinguish a predicate miss from an invoked listener returning void. Only `chain` interprets an invoked listener’s `PASS` as a request to continue.

A waiter uses its listener’s unsubscribe handle for `cancel()`. Ending the registration settles a pending waiter and releases its timer and owner cleanup.
