import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import type { CommandExports } from './adapters/export'
import { createCommandManifest, type CommandManifest } from './adapters/manifest'
import { schemaReferences, type JsonSchema } from './schema-references'

export {
	createCommandManifest,
	diffCommandExports,
	readCommandManifest,
	type CommandManifest,
} from './adapters/manifest'

function wireType(
	root: JsonSchema,
	prefix: string,
	declarations: string[],
	input: boolean,
): string {
	const references = schemaReferences(root)
	const refs = new Map<JsonSchema, string>()
	function type(schema: JsonSchema): string {
		if (typeof schema.$ref === 'string') {
			const target = references.resolve(schema.$ref)
			const existing = refs.get(target)
			if (existing) return existing
			const name = `${prefix}Ref${refs.size}`
			refs.set(target, name)
			declarations.push(`type ${name} = ${type(target)}`)
			return name
		}
		if (Object.hasOwn(schema, 'const')) return JSON.stringify(schema.const)
		if (Array.isArray(schema.enum))
			return schema.enum.map((v) => JSON.stringify(v)).join(' | ') || 'never'
		if (Array.isArray(schema.anyOf)) return schema.anyOf.map(type).join(' | ')
		switch (schema.type) {
			case 'object': {
				const props = Object.entries(schema.properties ?? {})
				const required = new Set(Array.isArray(schema.required) ? schema.required : [])
				const fields = props.map(([key, child]) => {
					const hasDefault =
						input && references.chain(child).some((node) => Object.hasOwn(node, 'default'))
					return `${JSON.stringify(key)}${required.has(key) && !hasDefault ? '' : '?'}: ${type(child)}`
				})
				if (schema.additionalProperties !== false) {
					const extra =
						typeof schema.additionalProperties === 'object' && schema.additionalProperties
							? type(schema.additionalProperties as JsonSchema)
							: 'JsonValue'
					const index = `[key: string]: ${extra}${fields.length > 0 || !input ? ' | undefined' : ''}`
					if (fields.length === 0) return `{ ${index} }`
					const named = `{ ${fields.join('; ')} }`
					const indexed = `{ ${[...fields, index].join('; ')} }`
					// Named interfaces do not implicitly have a TypeScript index signature.
					// The named arm admits those interfaces; the server still checks their extra keys.
					return input ? `(${named} | ${indexed})` : indexed
				}
				return fields.length > 0
					? `{ ${fields.join('; ')} }`
					: input
						? 'Record<string, never>'
						: 'Readonly<Record<never, never>>'
			}
			case 'array':
				return `Array<${schema.items ? type(schema.items as JsonSchema) : 'JsonValue'}>`
			case 'integer':
			case 'number':
				return 'number'
			case 'boolean':
			case 'string':
			case 'null':
				return schema.type
			default:
				return 'JsonValue'
		}
	}
	return type(root)
}

function emitTypes(manifest: CommandManifest): string {
	const declarations = [
		"import type { RpcTarget } from 'capnweb'",
		'type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }',
	]
	const rootMethods: string[] = []
	const groups = new Map<string, CommandManifest['commands'][number][]>()
	for (const member of manifest.commands) {
		const methods = groups.get(member.group)
		if (methods) methods.push(member)
		else groups.set(member.group, [member])
	}
	for (const [index, [group, members]] of [...groups].entries()) {
		const methods: string[] = []
		for (const [methodIndex, member] of members.entries()) {
			const prefix = `G${index}M${methodIndex}`
			const input = wireType(member.inputSchema, prefix + 'I', declarations, true)
			const output = wireType(member.outputSchema, prefix + 'O', declarations, false)
			if (member.access?.kind === 'caller') methods.push('  /** Requires a bound caller. */')
			if (member.access?.kind === 'permission') {
				const { definition, action, scope } = member.access
				const resource = scope ? ` with ${scope.key} from input.${scope.fromInput}` : ''
				const note = `Requires ${action} (${definition})${resource}.`
				methods.push(
					`  /** ${note.replaceAll('*/', '* /').replaceAll(/[\r\n\u2028\u2029]/g, ' ')} */`,
				)
			}
			methods.push(`  ${JSON.stringify(member.method)}(input: ${input}): Promise<${output}>`)
		}
		const iface = `Group${index}`
		declarations.push(`interface ${iface} extends RpcTarget {\n${methods.join('\n')}\n}`)
		rootMethods.push(`  readonly ${JSON.stringify(group)}: ${iface}`)
	}
	declarations.push(
		`export interface AppCommands extends RpcTarget {\n${rootMethods.join('\n')}\n}\n`,
	)
	return declarations.join('\n')
}

const generated = /^commands-[0-9a-f]{64}\.(?:d\.mts|json)$/

/** Write an installable type-only package from an explicit, already resolved export decision. */
export async function writeCommandPackage<Node>(
	members: CommandExports<Node>,
	options: { readonly out: string; readonly name: string },
): Promise<void> {
	const { name, out } = options
	if (
		!out.trim() ||
		name.length > 214 ||
		!/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(name)
	)
		throw new TypeError('Expected an output directory and a valid npm package name')

	const manifest = await createCommandManifest(members)
	const types = emitTypes(manifest)
	const metadata = JSON.stringify(manifest, null, 2) + '\n'
	const digest = createHash('sha256').update(types).update('\0').update(metadata).digest('hex')
	const typesFile = `commands-${digest}.d.mts`
	const dataFile = `commands-${digest}.json`
	const pkg = {
		name,
		version: `0.0.0+${digest.slice(0, 16)}`,
		type: 'module',
		private: true,
		types: './' + typesFile,
		exports: { '.': { types: './' + typesFile }, './commands.json': './' + dataFile },
		files: [typesFile, dataFile],
		peerDependencies: { capnweb: '*' },
	}
	const dir = resolve(out)
	await mkdir(dir, { recursive: true })
	const lockPath = resolve(dir, '.pluxel-commands.lock')
	let lock
	try {
		lock = await open(lockPath, 'wx', 0o600)
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
		throw new Error(
			`Command package has a writer lock at ${lockPath}. Retry after the writer settles. If it crashed, verify it has stopped before removing the lock.`,
			{ cause: error },
		)
	}
	try {
		await lock.writeFile(String(process.pid))
		try {
			const prior = JSON.parse(await readFile(resolve(dir, 'package.json'), 'utf8'))
			if (
				prior?.name !== name ||
				prior.private !== true ||
				typeof prior.types !== 'string' ||
				!/^\.\/commands-[0-9a-f]{64}\.d\.mts$/.test(prior.types) ||
				prior.exports?.['./commands.json'] !== prior.types.replace(/\.d\.mts$/, '.json')
			)
				throw new TypeError(`Output directory already contains a different package: ${dir}`)
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
		}
		// Readers see either complete package. Portable exclusive creation serializes all writers.
		await publish(typesFile, types)
		await publish(dataFile, metadata)
		await publish('package.json', JSON.stringify(pkg, null, 2) + '\n')
		for (const entry of await readdir(dir, { withFileTypes: true })) {
			if (entry.isFile() && generated.test(entry.name) && !pkg.files.includes(entry.name)) {
				await rm(resolve(dir, entry.name), { force: true })
			}
		}
	} finally {
		await lock.close()
		await rm(lockPath, { force: true })
	}

	async function publish(file: string, content: string) {
		const tmp = resolve(dir, `.${randomUUID()}.tmp`)
		try {
			await writeFile(tmp, content, { flag: 'wx' })
			await rename(tmp, resolve(dir, file))
		} finally {
			await rm(tmp, { force: true })
		}
	}
}
