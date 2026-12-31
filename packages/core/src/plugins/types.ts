// types.ts
// Shared plugin type aliases. Kept tiny for minimal type-level coupling.

import type { BasePlugin } from './composition/BasePlugin'
import type { PluginConfigSpec } from './spec'

export type AnyFn = (...args: any[]) => any
export type Newable<T> = new (...args: any[]) => T
export type Abstract<T> = abstract new (...args: any[]) => T
export type Identifier<T> = Newable<T> | Abstract<T>

/** Concrete Plugin constructor; carries optional `$spec?` so erased variables remain distinguishable from empty classes. */
export type PluginConstructor = Newable<BasePlugin> &
	Pick<typeof BasePlugin, 'definitionAddress' | 'nodeAddress' | 'fork'> & {
		readonly forkable?: true
		readonly $spec?: PluginConfigSpec
	}

/** Concrete Plugin constructor statically declared as forkable via `static readonly forkable = true`. */
export type ForkablePluginConstructor<P extends PluginConstructor = PluginConstructor> = P &
	Readonly<{ readonly forkable: true }>

/** Runtime + compile-time guard checking own `static readonly forkable = true` without walking prototypes. */
export function isForkablePlugin<P extends PluginConstructor>(
	ctor: P,
): ctor is ForkablePluginConstructor<P> {
	return Object.hasOwn(ctor, 'forkable') && ctor.forkable === true
}

/** Concrete or abstract Plugin declaration token. */
export type PluginToken = Identifier<BasePlugin> & Pick<typeof BasePlugin, 'definitionAddress'>
