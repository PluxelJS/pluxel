import { stat } from 'node:fs/promises'
import process from 'node:process'
import { dirname, resolve } from 'pathe'

export interface FindUpOptions {
  cwd?: string
  stopAt?: string
  type?: 'file' | 'directory'
}

export async function findUp(
  names: string | readonly string[],
  options: FindUpOptions = {},
): Promise<string | undefined> {
  const targets = typeof names === 'string' ? [names] : names
  let dir = resolve(options.cwd ?? process.cwd())
  const stopAt = options.stopAt ? resolve(options.stopAt) : undefined

  while (true) {
    for (const name of targets) {
      const candidate = resolve(dir, name)
      try {
        const info = await stat(candidate)
        if (
          !options.type
          || (options.type === 'file' && info.isFile())
          || (options.type === 'directory' && info.isDirectory())
        ) {
          return candidate
        }
      }
      catch {
        // Missing path or non-directory parent segment (e.g. ENOTDIR when cwd is a file path).
      }
    }

    if (stopAt && dir === stopAt)
      return undefined

    const parent = dirname(dir)
    if (parent === dir)
      return undefined

    dir = parent
  }
}
