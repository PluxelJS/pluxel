import type { WorkerTaskService } from './service'

/** Owner-bound access to the Host worker budget. */
export abstract class Workers {}
export interface Workers extends Pick<WorkerTaskService, 'ctx' | 'run' | 'runPrepared'> {}
