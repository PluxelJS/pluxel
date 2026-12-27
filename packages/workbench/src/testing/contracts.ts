import type { PluginTestTarget } from '@pluxel/core/internal/test'
import type { WorkbenchOpenableEntry, WorkbenchOpenedLocalEntry } from '../local-entry'
import type { WorkbenchPrincipal } from '../workbench/definition'
export type WorkbenchTestOpenOptions<
	Entry extends WorkbenchOpenableEntry,
	TTarget extends PluginTestTarget = PluginTestTarget,
> = Readonly<{
	target: TTarget
	entry: Entry
	principal: WorkbenchPrincipal
	/** Optional route location parsed by the production Workbench route matcher. */
	location?: string
	/** Cancels waiting and releases the session; admitted domain work is not rolled back. */
	signal?: AbortSignal
}>
export interface WorkbenchTestDriver<TTarget extends PluginTestTarget = PluginTestTarget> {
	open<const Entry extends WorkbenchOpenableEntry>(
		options: WorkbenchTestOpenOptions<Entry, TTarget>,
	): Promise<WorkbenchOpenedLocalEntry<Entry>>
}
