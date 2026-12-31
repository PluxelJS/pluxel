import type { SERVICE_ACCESS } from '@pluxel/core'
import type { NodeModuleService } from './service'

export abstract class NodeModuleHost {
	static readonly access = 'root' as const
}
export interface NodeModuleHost extends NodeModuleService {
	readonly [SERVICE_ACCESS]?: 'root'
}
export abstract class NodeModules {
	static readonly access = 'owner' as const
}
export interface NodeModules extends Pick<NodeModuleService, 'use'> {
	readonly [SERVICE_ACCESS]?: 'owner'
}
