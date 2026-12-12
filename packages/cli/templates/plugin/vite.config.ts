import { definePluxelStandalonePluginConfig } from '@pluxel/rolldown/workspace/starter'
import { defineConfig } from 'vite-plus'
import fmt from './oxfmt.config'
import lint from './oxlint.config'
import pack from './tsdown.config'

export default defineConfig(definePluxelStandalonePluginConfig({ fmt, lint, pack }))
