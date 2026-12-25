import { spawn } from 'node:child_process'
import process from 'node:process'

export interface ExecCommandOptions {
  cwd?: string
  stdio?: 'inherit' | 'pipe' | 'ignore'
  shell?: boolean
  throwOnError?: boolean
}

export interface ExecCommandResult {
  exitCode: number
  stdout: string
  stderr: string
}

export async function execCommand(
  command: string,
  args: readonly string[] = [],
  options: ExecCommandOptions = {},
): Promise<ExecCommandResult> {
  const { cwd, stdio = 'pipe', shell = false, throwOnError = false } = options

  return await new Promise<ExecCommandResult>((resolvePromise, reject) => {
    const child = spawn(command, args, {
      cwd,
      stdio,
      shell: shell || process.platform === 'win32',
    })

    let stdout = ''
    let stderr = ''
    if (child.stdout) {
      child.stdout.setEncoding('utf8')
      child.stdout.on('data', (chunk: string) => {
        stdout += chunk
      })
    }
    if (child.stderr) {
      child.stderr.setEncoding('utf8')
      child.stderr.on('data', (chunk: string) => {
        stderr += chunk
      })
    }

    child.once('error', reject)
    child.once('close', (code, signal) => {
      const exitCode = code ?? (signal ? 1 : 0)
      if (throwOnError && exitCode !== 0) {
        const suffix = args.length > 0 ? ` ${args.join(' ')}` : ''
        reject(new Error(`Command failed (${signal ?? `exit code ${exitCode}`}): ${command}${suffix}`))
        return
      }
      resolvePromise({ exitCode, stdout, stderr })
    })
  })
}
