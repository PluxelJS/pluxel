import { checkStarterWorkspace } from '@pluxel/rolldown/workspace/starter'
import { resolve } from 'node:path'

const count = await checkStarterWorkspace(resolve(import.meta.dirname, '..'))
console.info(`Workspace governance passed for ${count} package roots`)
