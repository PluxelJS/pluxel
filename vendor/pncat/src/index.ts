import type { CatalogOptions } from './types'

export * from './rules'
export type * from './types'
export * from './utils/merge'

export function defineConfig(config: Partial<CatalogOptions>): Partial<CatalogOptions> {
  return config
}
