import type { Context } from '../../context/Context'

// An owner and each of its Parts have distinct init windows within the same generation.
const initializing = new WeakSet<Context>()

export function openPluginInit(owner: Context): void {
	initializing.add(owner)
}

export function closePluginInit(owner: Context): void {
	initializing.delete(owner)
}

export function isPluginInitializing(owner: Context): boolean {
	return initializing.has(owner)
}
