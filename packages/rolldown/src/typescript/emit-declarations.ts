import { execFile, type PromiseWithChild } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const require = createRequire(import.meta.url)

type NativeCompilerCommand = Readonly<{ file: string; prefixArgs: readonly string[] }>

let cachedCommand: NativeCompilerCommand | undefined

function resolveNativeCompilerCommand(): NativeCompilerCommand {
	if (cachedCommand) return cachedCommand
	const tsPackageJson = require.resolve('typescript/package.json')
	const tsDir = dirname(tsPackageJson)
	try {
		const pkg = JSON.parse(readFileSync(tsPackageJson, 'utf8')) as {
			name?: string
			bin?: Record<string, string>
		}
		const pkgName = pkg.name ?? 'typescript'
		const baseName = pkgName.startsWith('@') ? pkgName.split('/')[1]! : pkgName
		const expectedBinName = baseName === 'typescript' ? 'tsc' : 'tsgo'
		const binNames = pkg.bin && typeof pkg.bin === 'object' ? Object.keys(pkg.bin) : []
		if (binNames.length === 1 && binNames[0] === expectedBinName) {
			const tsRequire = createRequire(tsPackageJson)
			const platformPackage = `@typescript/${baseName}-${process.platform}-${process.arch}`
			const platformPackageJson = tsRequire.resolve(`${platformPackage}/package.json`)
			let exe = join(dirname(platformPackageJson), 'lib', expectedBinName)
			if (process.platform === 'win32') {
				exe += '.exe'
				if (exe.length >= 248) exe = `\\\\?\\${exe}`
			}
			if (existsSync(exe)) {
				cachedCommand = { file: exe, prefixArgs: [] }
				return cachedCommand
			}
		}
	} catch {
		// Fall back to invoking TypeScript's JS bin wrapper through Node.
	}
	cachedCommand = {
		file: process.execPath,
		prefixArgs: [resolve(tsDir, 'bin/tsc')],
	}
	return cachedCommand
}

/** Run the installed native TypeScript emitter against an explicit project. */
export function emitNativeDeclarations(
	project: string,
	options: { cwd: string; signal?: AbortSignal },
): PromiseWithChild<{ stdout: string; stderr: string }> {
	const command = resolveNativeCompilerCommand()
	return exec(command.file, [...command.prefixArgs, '--project', project, '--pretty', 'false'], {
		...options,
		maxBuffer: 1024 * 1024,
	})
}
