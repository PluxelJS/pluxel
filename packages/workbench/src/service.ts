import type { HostService } from '@pluxel/host'
import { WorkbenchBackend, type WorkbenchServiceOptions } from './services/workbench'
import { createWorkbenchService } from './installation'
export { Workbench } from './token'
export type { WorkbenchServiceOptions, WorkbenchShortcutInput } from './services/workbench'

/** Explicit Workbench publication service. Transport and browser shell are separate attachments. */
export function workbenchService(options: WorkbenchServiceOptions = {}): HostService {
	return createWorkbenchService(options, (root, snapshot) => new WorkbenchBackend(root, snapshot))
}
