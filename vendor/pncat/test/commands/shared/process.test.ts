import * as p from '@clack/prompts'
import { resolveCommand } from 'package-manager-detector'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  parseCommandOptions,
  runAgentInstall,
  runAgentRemove,
  runHooks,
} from '@/commands/shared'
import { execCommand } from '@/utils/exec'
import { createFixtureOptions } from '../../_shared'

vi.mock('@clack/prompts', () => ({
  outro: vi.fn(),
  log: {
    info: vi.fn(),
    warn: vi.fn(),
  },
}))

vi.mock('package-manager-detector', () => ({
  resolveCommand: vi.fn(),
}))

vi.mock('@/utils/exec', () => ({
  execCommand: vi.fn(async () => ({ exitCode: 0, stdout: '', stderr: '' })),
}))

const resolveCommandMock = vi.mocked(resolveCommand)
const execMock = vi.mocked(execCommand)

describe('parseCommandOptions', () => {
  it('parses dependency args and save flag aliases', () => {
    const result = parseCommandOptions(['react', 'vite', '-D', '--save-exact', '-r'], createFixtureOptions('pnpm'))

    expect(result).toEqual({
      deps: ['react', 'vite'],
      isRecursive: true,
      isDev: true,
      isOptional: false,
      isPeer: false,
      isExact: true,
    })
  })

  it('prefers save-prod over save-dev/save-peer/save-optional', () => {
    const result = parseCommandOptions(['react', '--save-prod', '--save-dev', '--save-peer', '--save-optional'], createFixtureOptions('pnpm'))

    expect(result.isDev).toBe(false)
    expect(result.isPeer).toBe(false)
    expect(result.isOptional).toBe(false)
  })

  it('supports dependency list after -- separator', () => {
    const result = parseCommandOptions(['--save-dev', '--', '@scope/pkg', 'vitest'], createFixtureOptions('pnpm'))

    expect(result.deps).toEqual(['@scope/pkg', 'vitest'])
    expect(result.isDev).toBe(true)
  })

  it('skips long options with explicit values while collecting dependencies', () => {
    const result = parseCommandOptions(['--tag', 'next', 'react'], createFixtureOptions('pnpm'))
    expect(result.deps).toEqual(['react'])
  })

  it('skips short options with explicit values while collecting dependencies', () => {
    const result = parseCommandOptions(['-C', 'packages/app', 'react'], createFixtureOptions('pnpm'))
    expect(result.deps).toEqual(['react'])
  })

  it('handles short options without values when followed by another flag', () => {
    const result = parseCommandOptions(['-C', '--save-dev', 'react'], createFixtureOptions('pnpm'))
    expect(result.deps).toEqual(['react'])
    expect(result.isDev).toBe(true)
  })

  it('ignores --no-* boolean style flags while parsing dependencies', () => {
    const result = parseCommandOptions(['--no-frozen-lockfile', 'react'], createFixtureOptions('pnpm'))
    expect(result.deps).toEqual(['react'])
  })
})

describe('runAgentInstall', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('propagates installation failure without retrying', async () => {
    resolveCommandMock.mockReturnValue({ command: 'pnpm', args: ['install'] })
    execMock.mockRejectedValueOnce(new Error('install failed'))
    await expect(runAgentInstall({ silent: true })).rejects.toThrow('install failed')
    expect(execMock).toHaveBeenCalledTimes(1)
  })

  it('uses resolved install command when detector provides one', async () => {
    resolveCommandMock.mockReturnValue({
      command: 'pnpm',
      args: ['install'],
    } as ReturnType<typeof resolveCommand>)

    await runAgentInstall({
      agent: 'pnpm',
      cwd: '/repo',
      silent: true,
    })

    expect(execMock).toHaveBeenCalledWith('pnpm', ['install'], {
      cwd: '/repo',
      stdio: 'inherit',
      throwOnError: true,
    })
  })

  it('falls back to direct install command when detector returns undefined', async () => {
    resolveCommandMock.mockReturnValue(null)

    await runAgentInstall({
      agent: 'pnpm',
      cwd: '/repo',
      silent: true,
    })

    expect(execMock).toHaveBeenCalledWith('pnpm', ['install'], {
      cwd: '/repo',
      stdio: 'inherit',
      throwOnError: true,
    })
  })

  it('falls back to direct install command when detector throws', async () => {
    resolveCommandMock.mockImplementation(() => {
      throw new Error('resolver failed')
    })

    await runAgentInstall({
      agent: 'pnpm',
      cwd: '/repo',
      silent: true,
    })

    expect(execMock).toHaveBeenCalledWith('pnpm', ['install'], {
      cwd: '/repo',
      stdio: 'inherit',
      throwOnError: true,
    })
  })
})

describe('runAgentRemove', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('uses resolved uninstall command and passes recursive flag', async () => {
    resolveCommandMock.mockReturnValue({
      command: 'pnpm',
      args: ['remove', 'react', '--recursive'],
    } as ReturnType<typeof resolveCommand>)

    await runAgentRemove(['react'], {
      agent: 'pnpm',
      cwd: '/repo',
      recursive: true,
    })

    expect(execMock).toHaveBeenCalledWith('pnpm', ['remove', 'react', '--recursive'], {
      cwd: '/repo',
      stdio: 'inherit',
      throwOnError: true,
    })
  })

  it('propagates removal failure without retrying', async () => {
    resolveCommandMock.mockReturnValue({ command: 'pnpm', args: ['remove', 'react'] })
    execMock.mockRejectedValueOnce(new Error('remove failed'))
    await expect(runAgentRemove(['react'])).rejects.toThrow('remove failed')
    expect(execMock).toHaveBeenCalledTimes(1)
  })

  it('does nothing when no dependencies are provided', async () => {
    await runAgentRemove([], {
      agent: 'pnpm',
      cwd: '/repo',
    })

    expect(execMock).not.toHaveBeenCalled()
  })

  it('falls back to direct remove command when detector returns undefined', async () => {
    resolveCommandMock.mockReturnValue(null)

    await runAgentRemove(['react'], {
      agent: 'pnpm',
      cwd: '/repo',
      recursive: false,
    })

    expect(execMock).toHaveBeenCalledWith('pnpm', ['remove', 'react'], {
      cwd: '/repo',
      stdio: 'inherit',
      throwOnError: true,
    })
  })

  it('falls back to direct remove command when detector throws', async () => {
    resolveCommandMock.mockImplementation(() => {
      throw new Error('resolver failed')
    })

    await runAgentRemove(['react'], {
      agent: 'pnpm',
      cwd: '/repo',
      recursive: true,
    })

    expect(execMock).toHaveBeenCalledWith('pnpm', ['remove', 'react', '--recursive'], {
      cwd: '/repo',
      stdio: 'inherit',
      throwOnError: true,
    })
  })
})

describe('runHooks', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('runs string hook commands in shell mode', async () => {
    await runHooks('eslint --fix', { cwd: '/repo' })

    expect(execMock).toHaveBeenCalledWith('eslint --fix', [], {
      cwd: '/repo',
      stdio: 'inherit',
      shell: true,
      throwOnError: true,
    })
  })

  it('runs function hooks', async () => {
    const hook = vi.fn()
    await runHooks(hook)
    expect(hook).toHaveBeenCalledTimes(1)
  })

  it('logs warning when hook execution fails', async () => {
    execMock.mockRejectedValueOnce(new Error('failed'))

    await runHooks('eslint --fix', { cwd: '/repo' })

    expect(p.log.warn).toHaveBeenCalledWith('hook failed: eslint --fix')
  })
})
