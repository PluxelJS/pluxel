import { SERVICE_ACCESS } from '@pluxel/core'
import type { PluginWorkbench } from './workbench/definition'
import type { WorkbenchHostFacade } from './services/workbench'
export abstract class Workbench {
	static readonly access = 'owner' as const
}
export interface Workbench extends PluginWorkbench {
	readonly [SERVICE_ACCESS]?: 'owner'
}
export abstract class WorkbenchHost {
	static readonly access = 'root' as const
}
export interface WorkbenchHost extends WorkbenchHostFacade {
	readonly [SERVICE_ACCESS]?: 'root'
}
