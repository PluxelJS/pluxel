import { createHash, randomUUID } from 'node:crypto'
import { link, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { checkedExports, type CommandExports } from './adapters/export'

type JsonSchema = Record<string, unknown>

function wireType(
	root: JsonSchema,
	prefix: string,
	declarations: string[],
	input: boolean,
): string {
	const ids = new Map<string, JsonSchema>()
	const refs = new Map<JsonSchema, string>()
	function index(schema: JsonSchema): void {
		if (typeof schema.$id === 'string') ids.set(schema.$id, schema)
		for (const record of [schema.$defs, schema.properties])
			for (const child of Object.values(record ?? {})) index(child)
		for (const child of [schema.items, schema.additionalProperties])
			if (child && typeof child === 'object') index(child as JsonSchema)
		if (Array.isArray(schema.anyOf)) schema.anyOf.forEach(index)
	}
	index(root)
	function referenced(ref: string): JsonSchema {
		if (ref === '#') return root
		if (ids.has(ref)) return ids.get(ref)!
		if (!ref.startsWith('#/')) throw new TypeError(`Unknown schema reference ${ref}`)
		let schema = root
		for (const segment of ref.slice(2).split('/')) {
			const name = segment.replaceAll('~1', '/').replaceAll('~0', '~')
			if (!schema || !Object.hasOwn(schema, name))
				throw new TypeError(`Unknown schema reference ${ref}`)
			schema = schema[name] as JsonSchema
		}
		return schema
	}
	function type(schema: JsonSchema): string {
		if (typeof schema.$ref === 'string') {
			const target = referenced(schema.$ref)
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
				const fields = props.map(
					([key, child]) =>
						`${JSON.stringify(key)}${required.has(key) && !(input && Object.hasOwn(child, 'default')) ? '' : '?'}: ${type(child)}`,
				)
				if (schema.additionalProperties !== false) {
					const extra =
						typeof schema.additionalProperties === 'object' && schema.additionalProperties
							? type(schema.additionalProperties as JsonSchema)
							: 'JsonValue'
					return fields.length > 0
						? `{ ${fields.join('; ')} } & Record<string, ${extra}>`
						: `{ [key: string]: ${extra} }`
				}
				return fields.length > 0 ? `{ ${fields.join('; ')} }` : 'Record<string, never>'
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
	const groups = checkedExports(members)
	const declarations = [
		"import type { RpcTarget } from 'capnweb'",
		'type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }',
	]
	const rootMethods: string[] = []
	const manifest = []
	for (const [index, group] of Object.keys(groups).sort().entries()) {
		const methods: string[] = []
		for (const [i, method] of Object.keys(groups[group]!).sort().entries()) {
			const command = groups[group]![method]!
			const prefix = `G${index}M${i}`
			const input = wireType(command.inputSchema, prefix + 'I', declarations, true)
			const output = wireType(command.outputSchema, prefix + 'O', declarations, false)
			methods.push(`  ${JSON.stringify(method)}(input: ${input}): Promise<${output}>`)
			manifest.push({
				group,
				method,
				description: command.description,
				inputSchema: command.inputSchema,
				outputSchema: command.outputSchema,
				...(command.cli ? { cli: command.cli } : {}),
			})
		}
		const iface = `Group${index}`
		declarations.push(`interface ${iface} extends RpcTarget {\n${methods.join('\n')}\n}`)
		rootMethods.push(`  ${JSON.stringify(group)}(): ${iface}`)
	}
	declarations.push(
		`export interface AppCommands extends RpcTarget {\n${rootMethods.join('\n')}\n}\n`,
	)
	const types = declarations.join('\n')
	const metadata = JSON.stringify(manifest, null, 2) + '\n'
	const digest = createHash('sha256').update(types).update('\0').update(metadata).digest('hex')
	const typesFile = `commands-${digest}.d.mts`
	const dataFile = `commands-${digest}.json`
	const pkg = {
		name,
		version: '0.0.0',
		type: 'module',
		private: true,
		types: './' + typesFile,
		exports: { '.': { types: './' + typesFile }, './commands.json': './' + dataFile },
		files: [typesFile, dataFile],
		peerDependencies: { capnweb: '*' },
	}
	const dir = resolve(out)
	await mkdir(dir, { recursive: true })
	const manifestFile = resolve(dir, 'package.json')
	async function checkExisting(): Promise<void> {
		const prior = JSON.parse(await readFile(manifestFile, 'utf8'))
		if (prior.name !== name || !/^\.\/commands-[0-9a-f]{64}\.d\.mts$/.test(prior.types))
			throw new TypeError(`Output directory already contains a different package: ${dir}`)
	}
	try {
		await checkExisting()
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
	}
	// Files are immutable by content; publishing package.json last is the commit point for readers.
	async function publish(file: string, content: string) {
		const tmp = resolve(dir, `.${randomUUID()}.tmp`)
		try {
			await writeFile(tmp, content, { flag: 'wx' })
			if (file === 'package.json') {
				// A competing first writer may claim an empty output directory for another package.
				try {
					await link(tmp, manifestFile)
					return
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
				}
				await checkExisting()
			}
			await rename(tmp, resolve(dir, file))
		} finally {
			await rm(tmp, { force: true })
		}
	}
	await publish(typesFile, types)
	await publish(dataFile, metadata)
	await publish('package.json', JSON.stringify(pkg, null, 2) + '\n')
}
