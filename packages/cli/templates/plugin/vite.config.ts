import { definePluxelStandalonePluginConfig } from '@pluxel/rolldown/workspace/starter'
import fmt from './oxfmt.config'
import lint from './oxlint.config'
import pack from './tsdown.config'

export default definePluxelStandalonePluginConfig({ fmt, lint, pack })
