import { definePluxelPackageConfig } from '@pluxel/rolldown/workspace/starter'
import { defineConfig } from 'vite-plus'
import pack from './tsdown.config'

export default defineConfig(definePluxelPackageConfig({ pack }))
