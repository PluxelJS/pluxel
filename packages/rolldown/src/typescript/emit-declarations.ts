import { execFile, type PromiseWithChild } from 'node:child_process'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const require = createRequire(import.meta.url)

/** Run the installed native TypeScript emitter against an explicit project. */
export function emitNativeDeclarations(
	project: string,
	options: { cwd: string; signal?: AbortSignal },
): PromiseWithChild<{ stdout: string; stderr: string }> {
	return exec(
		process.execPath,
		[
			resolve(dirname(require.resolve('typescript/package.json')), 'bin/tsc'),
			'--project',
			project,
			'--pretty',
			'false',
		],
		{ ...options, maxBuffer: 1024 * 1024 },
	)
}
