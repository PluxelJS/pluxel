import process from 'node:process'

const DEFAULT_REGISTRY = 'https://registry.npmjs.org'

export async function getLatestVersion(name: string): Promise<string | null> {
  const registry = (process.env.npm_config_registry || DEFAULT_REGISTRY).replace(/\/+$/, '')
  const response = await fetch(`${registry}/${encodeURIComponent(name)}/latest`, {
    headers: { accept: 'application/json' },
  })
  if (!response.ok)
    return null
  const data = await response.json() as { version?: unknown }
  return typeof data.version === 'string' && data.version.length > 0 ? data.version : null
}
