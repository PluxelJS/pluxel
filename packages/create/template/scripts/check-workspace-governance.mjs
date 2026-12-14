import { checkPluxelWorkspace } from '@pluxel/rolldown/config'
import { resolve } from 'node:path'

const count = await checkPluxelWorkspace(resolve(import.meta.dirname, '..'))
console.info(`Workspace governance passed for ${count} package roots`)
