import type { PluginNodeTarget } from '@pluxel/core'
import { resolveNodeTarget, type ResolvedPluginNodeTarget } from '@pluxel/core/internal'

/** Capture evidence before normalizing identity; never restore it by looking up a definition. */
export function normalizePluginTarget(target: PluginNodeTarget): ResolvedPluginNodeTarget {
	return resolveNodeTarget(target)
}
