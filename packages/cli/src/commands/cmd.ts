import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { isAbsolute, resolve } from 'node:path'
import { createRemoteCommandCli, readCommandFailure } from '@pluxel/commands/capnweb'
import type { ArgvCommandDescriptor } from '@pluxel/commands/argv'

const usage = [
	'pluxel cmd --contract <file or package/commands.json> --endpoint <url> [options] <group> <method> [arguments]',
	'pluxel cmd --contract <file or package/commands.json> [options] --help [route]',
	'',
	'--shortcuts <file>   JSON array of resolved shortcut routes',
	'--headers <file>     HTTP headers as a JSON object of string values',
	'--                   End CLI options before the member or shortcut route',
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

async function readJson(file: string) {
	return JSON.parse(await readFile(file, 'utf8'))
}

async function readContract(file: string) {
	try {
		return await readJson(resolve(file))
	} catch (error) {
		if (
			(error as NodeJS.ErrnoException).code !== 'ENOENT' ||
			file.startsWith('.') ||
			isAbsolute(file)
		)
			throw error
	}
	const require = createRequire(resolve('package.json'))
	return await readJson(require.resolve(file))
}

export async function runCommandCli(argv: readonly string[]): Promise<void> {
	const options = new Map<string, string>()
	let showHelp = false
	let index = 0
	while (index < argv.length) {
		const token = argv[index]!
		if (!token.startsWith('-')) break
		index++
		if (token === '--') break
		if (token === '--help' || token === '-h') {
			showHelp = true
			continue
		}
		const equals = token.indexOf('=')
		const key = equals < 0 ? token : token.slice(0, equals)
		if (!['--endpoint', '--contract', '--shortcuts', '--headers'].includes(key))
			throw new Error(`Unknown cmd option "${key}"\n${usage}`)
		const value = equals < 0 ? argv[index++] : token.slice(equals + 1)
		if (!value || (equals < 0 && value.startsWith('--')))
			throw new Error(`Expected a value for ${key}`)
		if (options.has(key)) throw new Error(`Duplicate cmd option ${key}`)
		options.set(key, value)
	}
	const contract = options.get('--contract')
	const words = argv.slice(index)
	if (!contract) {
		if (words.length > 0 || (!showHelp && argv.length > 0))
			throw new Error('Expected --contract\n' + usage)
		process.stdout.write(usage + '\n')
		return
	}
	const shortcuts = options.get('--shortcuts')
	const cli = createRemoteCommandCli(
		await readContract(contract),
		shortcuts ? await readJson(resolve(shortcuts)) : [],
	)
	for (const diagnostic of cli.diagnostics)
		process.stderr.write(`${diagnostic.route}: ${diagnostic.message}\n`)
	if (showHelp || words.length === 0) {
		const entries = cli.list(words)
		if (words.length > 0 && entries.length === 0)
			throw new Error(`Unknown command route ${JSON.stringify(words)}`)
		process.stdout.write(
			entries.length > 0 ? entries.map(help).join('\n') + '\n' : 'No exported commands.\n',
		)
		return
	}
	const call = cli.resolve(words)
	if (!call) throw new Error(`Unknown command route ${JSON.stringify(words.slice(0, 2))}`)
	const endpoint = options.get('--endpoint')
	if (!endpoint) throw new Error('Expected --endpoint for command invocation')
	const headers = new Headers()
	const file = options.get('--headers')
	if (file) {
		const values: unknown = await readJson(resolve(file))
		if (values === null || typeof values !== 'object' || Array.isArray(values))
			throw new Error('Expected a JSON object for --headers')
		for (const [key, value] of Object.entries(values)) {
			if (typeof value !== 'string') throw new Error(`Expected a string header for "${key}"`)
			headers.set(key, value)
		}
	}
	try {
		const output = await call.invoke(new Request(endpoint, { headers }))
		process.stdout.write(JSON.stringify(output) + '\n')
	} catch (error) {
		const failure = readCommandFailure(error)
		if (failure) throw new Error(JSON.stringify(failure), { cause: error })
		throw error
	}
}
