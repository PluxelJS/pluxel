// Vite+ bundles relative literal imports and resolves bare ones while discovering tasks.
// Resolve the installed runtime only after its compile task has finished.
export function loadPackRuntime(): Promise<typeof import('../tsdown/pack-runtime')> {
	return import(import.meta.resolve('@pluxel/rolldown/internal/pack-runtime'))
}

export function loadWorkspaceRuntime(): Promise<typeof import('../workspace/internal-entry')> {
	return import(import.meta.resolve('@pluxel/rolldown/internal/workspace'))
}
