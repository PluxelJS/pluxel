// types.ts
// Shared plugin type aliases. Kept tiny for minimal type-level coupling.

import type { BasePlugin } from './composition/BasePlugin'
import type { PLUXEL_SPEC } from './composition/symbols'
import type { PluginSpecDeclaration } from './spec'

export type AnyFn = (...args: any[]) => any
export type Newable<T> = new (...args: any[]) => T
export type Abstract<T> = abstract new (...args: any[]) => T
export type Identifier<T> = Newable<T> | Abstract<T>

/** Concrete Plugin constructor; carries optional `[PLUXEL_SPEC]?` so erased variables remain distinguishable from empty classes. */
export type PluginConstructor = Newable<BasePlugin> &
	Pick<typeof BasePlugin, 'definitionAddress' | 'nodeAddress'> & {
		readonly [PLUXEL_SPEC]?: PluginSpecDeclaration
	}

/** Concrete Plugin constructor statically declared as forkable via `static readonly [PLUXEL_SPEC] = { forkable: true, ... } as const`. */
export type ForkablePluginConstructor<P extends PluginConstructor = PluginConstructor> = P &
	Readonly<{ readonly [PLUXEL_SPEC]: Readonly<{ readonly forkable: true }> }>

/** Concrete or abstract Plugin declaration token. */
export type PluginToken = Identifier<BasePlugin> & Pick<typeof BasePlugin, 'definitionAddress'>
