/** Class-level static contract slot for Plugin and PluginPart (`forkable` / `config` / `parts`). */
export const PLUXEL_SPEC: unique symbol = Symbol('@pluxel/core/PLUXEL_SPEC')
/** @internal Phantom marker carrying schema type S on ConfigHandle<S>. */
export declare const CONFIG_HANDLE_SCHEMA: unique symbol
/** @internal Capability fields may expose a caller-bound facade through this hook. */
export const CALLER_CONTEXT_BIND: unique symbol = Symbol('pluxel:plugin:caller-context-bind')
/** @internal Marks an init rejection caused by a cleanup returned after drain began. */
export const LATE_INIT_CLEANUP_ERROR: unique symbol = Symbol(
	'pluxel:plugin:late-init-cleanup-error',
)
