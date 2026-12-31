import { execFile, type PromiseWithChild } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const require = createRequire(import.meta.url)

type NativeCompilerCommand = Readonly<{ file: string; prefixArgs: readonly string[] }>

let cachedCommand: NativeCompilerCommand | undefined

function isMuslLinux(): boolean {
	if (process.platform !== 'linux') return false
	try {
		const report = process.report?.getReport?.() as
			| { header?: { glibcVersionRuntime?: unknown } }
			| undefined
		if (report?.header && 'glibcVersionRuntime' in report.header) {
			return !report.header.glibcVersionRuntime
		}
	} catch {
		// Fall through to glibc default when report is unavailable.
	}
	return false
}

function resolveTsrsPlatformPackage(): string | undefined {
	if (process.platform === 'linux') {
		const suffix = isMuslLinux() ? 'musl' : 'gnu'
		if (process.arch === 'x64' || process.arch === 'arm64') {
			return `@tsrs/linux-${process.arch}-${suffix}`
		}
		return undefined
	}
	if (process.platform === 'darwin' && (process.arch === 'arm64' || process.arch === 'x64')) {
		return `@tsrs/darwin-${process.arch}`
	}
	if (process.platform === 'win32' && (process.arch === 'x64' || process.arch === 'arm64')) {
		return `@tsrs/win32-${process.arch}`
	}
	return undefined
}

function resolveNativeCompilerCommand(): NativeCompilerCommand {
	if (cachedCommand) return cachedCommand
	const override = process.env.TSRS_BINARY
	if (override && existsSync(override)) {
		cachedCommand = { file: override, prefixArgs: [] }
		return cachedCommand
	}
	const tsrsPackageJson = require.resolve('tsrs/package.json')
	const tsrsDir = dirname(tsrsPackageJson)
	try {
		const platformPackage = resolveTsrsPlatformPackage()
		if (platformPackage) {
			const tsrsRequire = createRequire(tsrsPackageJson)
			const platformPackageJson = tsrsRequire.resolve(`${platformPackage}/package.json`)
			let exe = join(
				dirname(platformPackageJson),
				process.platform === 'win32' ? 'tsrs.exe' : 'tsrs',
			)
			if (process.platform === 'win32' && exe.length >= 248) {
				exe = `\\\\?\\${exe}`
			}
			if (existsSync(exe)) {
				cachedCommand = { file: exe, prefixArgs: [] }
				return cachedCommand
			}
		}
	} catch {
		// Fall back to invoking tsrs's JS bin wrapper through Node.
	}
	cachedCommand = {
		file: process.execPath,
		prefixArgs: [resolve(tsrsDir, 'bin/tsrs')],
	}
	return cachedCommand
}

/** Run the installed native tsrs emitter against an explicit project. */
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
