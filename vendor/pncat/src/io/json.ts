import { readFile, writeFile } from 'node:fs/promises'

const DEFAULT_INDENT = '  '
const INDENT_RE = /^(?:( )+|\t+)/

function detectIndentFromText(text: string): string {
  const counts = new Map<string, number>()
  let prevLen = 0
  let prevType: ' ' | '\t' | '' = ''

  for (const line of text.split(/\r?\n/)) {
    if (line.length === 0)
      continue
    const match = INDENT_RE.exec(line)
    if (!match) {
      prevLen = 0
      prevType = ''
      continue
    }

    const indent = match[0]
    const type: ' ' | '\t' = match[1] ? ' ' : '\t'
    const len = indent.length
    const diff = type === prevType ? Math.abs(len - prevLen) : len
    if (diff > 0) {
      const unit = type.repeat(diff)
      counts.set(unit, (counts.get(unit) ?? 0) + 1)
    }

    prevLen = len
    prevType = type
  }

  let best = ''
  let bestCount = 0
  for (const [unit, count] of counts) {
    if (count > bestCount || (count === bestCount && unit.length < best.length)) {
      best = unit
      bestCount = count
    }
  }

  return best
}

export async function detectIndent(filepath: string): Promise<string> {
  try {
    const rawText = await readFile(filepath, 'utf-8')
    return detectIndentFromText(rawText) || DEFAULT_INDENT
  }
  catch {
    return DEFAULT_INDENT
  }
}

export async function readJsonFile<T = unknown>(filepath: string): Promise<T> {
  const rawText = await readFile(filepath, 'utf-8')
  return JSON.parse(rawText) as T
}

export async function writeJsonFile(filepath: string, data: unknown): Promise<void> {
  const indent = await detectIndent(filepath)
  await writeFile(filepath, `${JSON.stringify(data, null, indent)}\n`, 'utf-8')
}
