import { createRequire } from 'node:module'
import { isAbsolute, resolve } from 'node:path'
import { ArgumentSyntaxError, CommandConfigError } from '@pluxel/commands'
import {
	commandDigestHeader,
	createRemoteCommandCli,
	discoverCommandManifest,
	readCommandFailure,
} from '@pluxel/commands/capnweb'
import { readCommandManifest } from '@pluxel/commands/manifest'
import { parseInput, readBoundedFile } from '@pluxel/agent-sdk/internal/cli'
import { readPackageJSON } from 'pkg-types'
import type { ArgvCommandDescriptor } from '@pluxel/commands/argv'

const usage = [
	'pluxel cmd --contract <file or package/commands.json> --endpoint <url> [options] <path...> [arguments]',
	'pluxel cmd --discover --endpoint <url> [options] [path...]',
	'pluxel cmd --contract <file or package/commands.json> [options] [route] --help',
	'',
	'--shortcuts <file>   JSON array of resolved shortcut routes',
	'--headers <file>     HTTP headers as a JSON object of string values (16 KiB)',
	'--input <JSON>       Use a complete JSON input object',
	'--input-file <file>  Read JSON input from a file or - for stdin (1 MiB)',
	'--timeout <ms>      Cancel the request after this duration',
	'--profile <name>    Load settings from package.json pluxel.cmd.profiles',
	'--check-digest      Include the contract digest in HTTP requests',
	'--yes               Acknowledge a command annotated as destructive',
	'--json              Print structured failure data on stderr',
	'--                  End CLI options before the member or shortcut route',
].join('\n')

function help(command: ArgvCommandDescriptor): string {
	const lines = [command.usage + '  ' + command.description]
	for (const param of command.parameters) {
		const names =
			param.kind === 'option'
				? ['--' + param.name, ...param.aliases.map((a) => (a.length === 1 ? '-' : '--') + a)].join(
						', ',
					)
				: param.name
		const info = [
			param.description,
			param.choices?.join(' | '),
			Object.hasOwn(param, 'defaultValue')
				? 'default ' + JSON.stringify(param.defaultValue)
				: undefined,
		].filter(Boolean)
		if (info.length > 0 || param.aliases.length > 0) lines.push('  ' + [names, ...info].join('  '))
	}
	return lines.join('\n')
}

async function readJson(file: string, limit = 8 * 1024 * 1024): Promise<unknown> {
	const bytes = await readBoundedFile(file, limit)
	try {
		return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
	} catch {
		throw new TypeError('Expected a valid UTF-8 JSON file')
	}
}

async function readContract(file: string) {
	try {
		return await readCommandManifest(await readJson(resolve(file)))
	} catch (error) {
		if (
			(error as NodeJS.ErrnoException).code !== 'ENOENT' ||
			file.startsWith('.') ||
			isAbsolute(file)
		)
			throw error
	}
	const require = createRequire(resolve('package.json'))
	return readCommandManifest(await readJson(require.resolve(file)))
}

async function readHeaders(file: string): Promise<Headers> {
	try {
		const values = await readJson(resolve(file), 16 * 1024)
		if (!values || typeof values !== 'object' || Array.isArray(values))
			throw new TypeError('Expected HTTP headers object')
		const headers = new Headers()
		for (const [key, value] of Object.entries(values)) {
			if (typeof value !== 'string') throw new TypeError('Expected string header values')
			headers.set(key, value)
		}
		return headers
	} catch {
		throw new TypeError(
			'--headers expects a readable regular file of at most 16 KiB with a JSON object of valid HTTP header strings',
		)
	}
}

async function readInput(inline: string | undefined, file: string | undefined) {
	if (inline !== undefined) return parseInput(inline)
	if (file !== '-') {
		const bytes = await readBoundedFile(resolve(file!))
		return parseInput(decodeUtf8(bytes))
	}
	const chunks: Buffer[] = []
	let size = 0
	for await (const chunk of process.stdin) {
		const bytes = Buffer.from(chunk)
		size += bytes.length
		if (size > 1024 * 1024) throw new TypeError('JSON input exceeds 1 MiB')
		chunks.push(bytes)
	}
	return parseInput(decodeUtf8(Buffer.concat(chunks)))
}

function decodeUtf8(bytes: Buffer): string {
	try {
		return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
	} catch {
		throw new TypeError('Expected valid UTF-8 JSON input')
	}
}

const argumentOptions = new Set([
	'--endpoint',
	'--contract',
	'--shortcuts',
	'--headers',
	'--input',
	'--input-file',
	'--timeout',
	'--profile',
])
const flagOptions = new Set(['--help', '--json', '--discover', '--check-digest', '--yes'])

type CommandProfile = {
	readonly endpoint?: string
	readonly contract?: string
	readonly shortcuts?: string
	readonly headers?: string
	readonly timeout?: number
	readonly profiles?: Record<string, CommandProfile>
}

async function commandProfile(name: string | undefined): Promise<CommandProfile> {
	let raw: unknown
	try {
		const project = await readPackageJSON(process.cwd())
		raw = (project.pluxel as { cmd?: unknown } | undefined)?.cmd
	} catch (error) {
		if (name !== undefined)
			throw new TypeError(`Could not read project settings for command profile ${name}`, {
				cause: error,
			})
	}
	if (raw === undefined && name === undefined) return {}
	if (!raw || typeof raw !== 'object' || Array.isArray(raw))
		throw new TypeError('Project pluxel.cmd settings must be an object')
	const settings = raw as CommandProfile
	const profile =
		name === undefined
			? undefined
			: Object.hasOwn(settings.profiles ?? {}, name) && settings.profiles![name]
	if (name !== undefined && (!profile || typeof profile !== 'object' || Array.isArray(profile)))
		throw new TypeError(`Unknown command profile ${name}`)
	const effective = { ...settings, ...profile }
	for (const key of ['endpoint', 'contract', 'shortcuts', 'headers'] as const) {
		const value = effective[key]
		if (value !== undefined && (typeof value !== 'string' || !value.trim()))
			throw new TypeError(`Invalid project pluxel.cmd.${key}`)
	}
	return effective
}

export async function runCommandCli(argv: readonly string[]): Promise<void> {
	const options = new Map<string, string>()
	const flags = new Set<string>()
	try {
		let index = 0
		while (index < argv.length) {
			const token = argv[index]!
			if (!token.startsWith('-')) break
			index++
			if (token === '--') break
			const equals = token.indexOf('=')
			const name = equals < 0 ? token : token.slice(0, equals)
			const key = name === '-h' ? '--help' : name
			if (options.has(key) || flags.has(key)) throw new TypeError(`Duplicate cmd option ${key}`)
			if (flagOptions.has(key) && equals < 0) {
				flags.add(key)
				continue
			}
			if (!argumentOptions.has(key)) throw new TypeError(`Unknown cmd option "${key}"`)
			const value = equals < 0 ? argv[index++] : token.slice(equals + 1)
			if (!value || (equals < 0 && value.startsWith('--')))
				throw new TypeError(`Expected a value for ${key}`)
			options.set(key, value)
		}
		const words = argv.slice(index)
		const trailing = words.at(-1)
		const showHelp =
			flags.has('--help') || ((trailing === '--help' || trailing === '-h') && !words.includes('--'))
		if (showHelp && (trailing === '--help' || trailing === '-h')) words.pop()
		const profile = await commandProfile(options.get('--profile'))
		const contract =
			options.get('--contract') ?? process.env.PLUXEL_CMD_CONTRACT ?? profile.contract
		const discover = flags.has('--discover')
		if (discover && options.has('--contract'))
			throw new TypeError('Choose --contract or --discover')
		if (!contract && !discover) {
			if (words.length > 0 || (!showHelp && argv.length > 0))
				throw new TypeError('Expected --contract or --discover')
			process.stdout.write(usage + '\n')
			return
		}
		let connection: Request | { url: string; signal?: AbortSignal } | undefined
		async function connect() {
			if (connection) return connection
			const endpoint =
				options.get('--endpoint') ?? process.env.PLUXEL_CMD_ENDPOINT ?? profile.endpoint
			if (!endpoint) throw new TypeError('Expected --endpoint for command invocation')
			const url = URL.canParse(endpoint) ? new URL(endpoint) : undefined
			if (!url || url.username || url.password)
				throw new TypeError('Expected a command endpoint URL without inline credentials')
			const timeout = options.has('--timeout') ? Number(options.get('--timeout')) : profile.timeout
			if (
				timeout !== undefined &&
				(!Number.isSafeInteger(timeout) || timeout <= 0 || timeout > 2147483647)
			)
				throw new TypeError(
					'--timeout must be a positive integer in milliseconds, at most 2147483647',
				)
			const signal = timeout === undefined ? undefined : AbortSignal.timeout(timeout)
			const headers = options.get('--headers') ?? profile.headers
			if (url.protocol === 'ws:' || url.protocol === 'wss:') {
				if (headers || flags.has('--check-digest'))
					throw new TypeError('HTTP headers and digest checks require an HTTP endpoint')
				return (connection = { url: url.href, signal })
			}
			if (url.protocol !== 'http:' && url.protocol !== 'https:')
				throw new TypeError('Expected an HTTP or WebSocket command endpoint')
			return (connection = new Request(url, {
				signal,
				headers: headers ? await readHeaders(headers) : undefined,
			}))
		}
		const manifest = discover
			? await discoverCommandManifest(await connect())
			: await readContract(contract!)
		const shortcuts = options.get('--shortcuts') ?? profile.shortcuts
		const configuration = shortcuts ? await readJson(resolve(shortcuts)) : []
		if (!Array.isArray(configuration)) throw new TypeError('Expected a command shortcuts array')
		const cli = createRemoteCommandCli(manifest.commands, configuration)
		if (!flags.has('--json')) {
			for (const diagnostic of cli.diagnostics)
				process.stderr.write(`${diagnostic.route}: ${diagnostic.message}\n`)
		}
		if (showHelp || words.length === 0) {
			const entries = cli.list(words)
			if (words.length > 0 && entries.length === 0)
				throw new TypeError(`Unknown command route ${JSON.stringify(words)}`)
			process.stdout.write(
				entries.length > 0 ? entries.map(help).join('\n') + '\n' : 'No exported commands.\n',
			)
			return
		}
		const inline = options.get('--input')
		const file = options.get('--input-file')
		if (inline !== undefined && file !== undefined)
			throw new TypeError('Choose --input or --input-file')
		const structured =
			inline !== undefined || file !== undefined
				? { input: await readInput(inline, file) }
				: undefined
		const call = cli.resolve(words, structured)
		if (!call) throw new TypeError(`Unknown command route ${JSON.stringify(words.slice(0, 2))}`)
		if (call.annotations?.destructive && !flags.has('--yes'))
			throw new TypeError('This command is marked destructive. Pass --yes to invoke it.')
		const request = await connect()
		if (flags.has('--check-digest') && request instanceof Request)
			request.headers.set(commandDigestHeader, manifest.digest)
		const output = await call.invoke(request)
		process.stdout.write(JSON.stringify(output) + '\n')
	} catch (error) {
		const message = error instanceof Error ? error.message : 'Command failed'
		const failure =
			readCommandFailure(error) ??
			(ArgumentSyntaxError.is(error) || CommandConfigError.is(error)
				? { _tag: error._tag, message, ...(error.details ? { details: error.details } : {}) }
				: {
						_tag:
							error instanceof Error && error.name === 'TimeoutError'
								? 'TimeoutError'
								: 'CommandCliError',
						message,
					})
		process.stderr.write(
			flags.has('--json')
				? JSON.stringify(failure) + '\n'
				: failure._tag + ' ' + failure.message + '\n',
		)
		process.exitCode = 1
	}
}
