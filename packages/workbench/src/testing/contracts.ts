import type { PluginTestTarget } from '@pluxel/core/internal/test'
import type {
	WorkbenchOpenableEntry,
	WorkbenchLocalEntryOptions,
	WorkbenchOpenedLocalEntry,
} from '../local-entry'
export type WorkbenchTestOpenOptions<
	Entry extends WorkbenchOpenableEntry,
	TTarget extends PluginTestTarget = PluginTestTarget,
> = Omit<WorkbenchLocalEntryOptions<Entry>, 'target'> & Readonly<{ target: TTarget }>
export interface WorkbenchTestDriver<TTarget extends PluginTestTarget = PluginTestTarget> {
	open<const Entry extends WorkbenchOpenableEntry>(
		options: WorkbenchTestOpenOptions<Entry, TTarget>,
	): Promise<WorkbenchOpenedLocalEntry<Entry>>
}
