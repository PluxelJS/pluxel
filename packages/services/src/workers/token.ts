import type { SERVICE_ACCESS } from '@pluxel/core'
import type { WorkerTaskService } from './service'

/** Owner-bound access to the Host worker budget. */
export abstract class Workers {
	static readonly access = 'owner' as const
}
export interface Workers extends Pick<WorkerTaskService, 'run' | 'runPrepared'> {
	readonly [SERVICE_ACCESS]?: 'owner'
}
