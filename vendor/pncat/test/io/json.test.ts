import { readFile, writeFile } from 'node:fs/promises'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { detectIndent, readJsonFile, writeJsonFile } from '@/io'

vi.mock('node:fs/promises', () => ({
  readFile: vi.fn(),
  writeFile: vi.fn(),
}))

const readFileMock = vi.mocked(readFile)
const writeFileMock = vi.mocked(writeFile)

beforeEach(() => {
  vi.clearAllMocks()
})

describe('detectIndent', () => {
  it('returns detected indentation from file content', async () => {
    readFileMock.mockResolvedValue('{\n\t"a": 1\n}')

    await expect(detectIndent('/repo/package.json')).resolves.toBe('\t')
  })

  it('returns four spaces when content uses four-space indentation', async () => {
    readFileMock.mockResolvedValue('{\n    "a": {\n        "b": 1\n    }\n}')

    await expect(detectIndent('/repo/package.json')).resolves.toBe('    ')
  })

  it('falls back to two spaces when content has no indentation', async () => {
    readFileMock.mockResolvedValue('{"a":1}')

    await expect(detectIndent('/repo/package.json')).resolves.toBe('  ')
  })

  it('falls back to two spaces when reading file fails', async () => {
    readFileMock.mockRejectedValue(new Error('ENOENT'))
    await expect(detectIndent('/repo/missing.json')).resolves.toBe('  ')
  })
})

describe('readJsonFile', () => {
  it('parses JSON text into object', async () => {
    readFileMock.mockResolvedValue('{"name":"pncat","private":true}')
    await expect(readJsonFile('/repo/package.json'))
      .resolves
      .toEqual({ name: 'pncat', private: true })
  })
})

describe('writeJsonFile', () => {
  it('writes prettified JSON using detected indent', async () => {
    readFileMock.mockResolvedValue('{\n\t"name": "old"\n}')

    await writeJsonFile('/repo/package.json', {
      name: 'pncat',
      private: true,
    })

    expect(writeFileMock).toHaveBeenCalledWith(
      '/repo/package.json',
      '{\n\t"name": "pncat",\n\t"private": true\n}\n',
      'utf-8',
    )
  })
})
