---
packages:
  '@pluxel/core': major
  '@pluxel/host': major
  '@pluxel/host-vite': major
  '@pluxel/workbench': major
  '@pluxel/create': minor
---

## Native TanStack Store state, read-isomorphic Workbench state, and Context-owned event channels

### Native `ctx.state` replacing TinyBase

Removed TinyBase across the framework (`ctx.tinybase`, `coreConfig.tinybase`, `TinyBase*` errors/types, and TinyBase singletons) in favor of native `@tanstack/store` re-exported from `@pluxel/core/store`.

- Plugins open a generation-owned store via `await this.ctx.state.open(initial, { durable?, schema? })`, backed by `services/state/nodes/<hash>.json` (`format: 'pluxel.state'`) with synchronous Standard Schema validation, deep-frozen snapshots, and single-pass UTF-8 document encoding that rejects unpaired surrogates.
- `@pluxel/host/cloudflare` accepts `{ documents?: HostDocumentProvider }` on `createWorkerHost()` and drains `ctx.state` writes at the end of `worker.run()`. `HostDocumentProvider` methods are renamed `documents()` → `open()` and `documentRetention()` → `retention()`.
- `@pluxel/workbench` adds read-isomorphic state on `workbench.view<Api, State>()` and `workbench.content({ store })`, streaming initial snapshots and updates over Cap'n Web to browser renderers consuming `useSelector(store, selector)` from `@pluxel/workbench/react`.

### Eventure 0.6.0 & Context-owned `EventChannel`

Upgraded vendored Eventure to `0.6.0` and bound named event channels directly to their owning Context.

- Removed `EvtChannel`. Create provider channels with `this.ctx.events.channel<D>(config?)` or grouped channels with `this.ctx.events.group((channel) => ({ ... }))`, returning caller-bound `EventChannel<D>` facades with automatic cleanup.
- Exported `PASS` and `ChainResult` for `EventChannel.chain(...)` request claiming.
- Removed `EventsWhenGuard`, `onceFront()`, `manyFront()`, and the predicate 3rd parameter on `once()`/`many()`. Use composable `ctx.events.at(event, 'front' | index)` and `ctx.events.when(event, predicate)` scopes plus `{ signal }` subscription options.
- `waitFor` now preserves the original `signal.reason` on abort, `waterfall` requires a `terminal` function, and `EventsConfig` replaces `catchPromiseError` / `checkSyncFuncReturnPromise` with `captureRejections: 'none' | 'native-async' | 'all'`.

### Migration

1. Replace `ctx.tinybase` with `ctx.state`, `coreConfig.tinybase` with `coreConfig.state`, `TinyBase*` types/errors with `State*`, and import `Store`, `batch`, and `createStore` from `@pluxel/core/store`.
2. Update custom `HostDocumentProvider` implementations from `documents()` / `documentRetention()` to `open()` / `retention()`.
3. Replace `new EvtChannel(ctx)` with `this.ctx.events.channel<...>()` (or `this.ctx.events.group(...)`), rename `EvtChannel` → `EventChannel` and `EventsServiceConfig` → `EventsConfig`, and migrate `onceFront` / `manyFront` to `.at(..., 'front').once(...)` / `.many(...)`.
