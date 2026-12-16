import { schemaReferences, type JsonSchema } from '../schema-references'
import type { CommandManifest, CommandManifestMember } from './manifest'

const reservedTypeNames = new Set([
	'CommandJsonValue',
	'CommandManifestDigest',
	'CommandPathSpec',
	'CommandPathMap',
	'CommandPaths',
	'CommandClient',
	'CommandRpcInput',
	'CommandRpcOutput',
	'RpcStub',
	'RpcTarget',
	'Disposable',
])

function comment(lines: readonly string[], indent = ''): string {
	const clean = lines.map((line) => line.trim()).filter(Boolean)
	if (clean.length === 0) return ''
	const rendered = clean
		.join('\n\n')
		.replaceAll('*/', '* /')
		.split(/\r?\n/)
		.map((line) => `${indent} * ${line}`)
		.join('\n')
	return `${indent}/**\n${rendered}\n${indent} */\n`
}

function pascalName(parts: readonly string[]): string {
	const raw = parts
		.flatMap((part) => part.split(/[^A-Za-z0-9]+/))
		.filter(Boolean)
		.map((part) => part[0]!.toUpperCase() + part.slice(1))
		.join('')
	return raw && /^[A-Za-z_]/.test(raw) ? raw : `Schema${raw || 'Type'}`
}

function renderDocLines(schema: Readonly<JsonSchema>): string[] {
	const lines: string[] = []
	if (typeof schema.description === 'string' && schema.description.trim()) {
		lines.push(schema.description.trim())
	}
	if (schema.deprecated === true) lines.push('@deprecated')
	if (Object.hasOwn(schema, 'default')) {
		lines.push(`@defaultValue ${JSON.stringify(schema.default)}`)
	}
	return lines
}

class SchemaDeclarationWriter {
	readonly #names = new Set<string>(reservedTypeNames)
	readonly #emitted: string[] = []
	#usesJsonValue = false

	renderSchema(root: Readonly<JsonSchema>, prefix: string, role: 'Input' | 'Output'): string {
		const refs = schemaReferences(root)
		const aliases = new Map<JsonSchema, string>()
		const active = new Set<JsonSchema>()
		const defs =
			root.$defs && typeof root.$defs === 'object'
				? (root.$defs as Record<string, JsonSchema>)
				: undefined
		const defNames = new Map<JsonSchema, string>()
		if (defs) {
			for (const [name, schema] of Object.entries(defs)) {
				if (schema && typeof schema === 'object') defNames.set(schema, name)
			}
		}

		const allocateAlias = (node: JsonSchema): string => {
			const existing = aliases.get(node)
			if (existing) return existing
			const hint = defNames.get(node) ?? (typeof node.$id === 'string' ? node.$id : role)
			const base = pascalName([prefix, hint])
			let candidate = base
			for (let index = 2; this.#names.has(candidate); index++) {
				candidate = `${base}${index}`
			}
			this.#names.add(candidate)
			aliases.set(node, candidate)
			return candidate
		}

		const materialize = (node: JsonSchema, indent: string): string => {
			const existing = aliases.get(node)
			if (existing) return existing
			if (active.has(node)) return allocateAlias(node)
			active.add(node)
			try {
				const shape = renderNode(node, indent)
				const promoted = aliases.get(node)
				if (promoted) {
					const body = indent === '' ? shape : renderNode(node, '')
					this.#emitted.push(`${comment(renderDocLines(node))}export type ${promoted} = ${body};`)
					return promoted
				}
				return shape
			} finally {
				active.delete(node)
			}
		}

		const renderNode = (node: JsonSchema, indent: string): string => {
			if (typeof node.$ref === 'string') {
				const target = refs.resolve(node.$ref)
				const alias = aliases.get(target)
				if (alias) return alias
				if (active.has(target) || defNames.has(target)) {
					const name = allocateAlias(target)
					if (!active.has(target)) {
						active.add(target)
						try {
							const body = renderNode(target, '')
							this.#emitted.push(`${comment(renderDocLines(target))}export type ${name} = ${body};`)
						} finally {
							active.delete(target)
						}
					}
					return name
				}
				return materialize(target, indent)
			}
			if (Object.hasOwn(node, 'const')) return JSON.stringify(node.const)
			if (Array.isArray(node.enum)) {
				if (node.enum.length === 0) return 'never'
				return `(${node.enum.map((value) => JSON.stringify(value)).join(' | ')})`
			}
			if (Array.isArray(node.anyOf)) {
				const branches = (node.anyOf as JsonSchema[]).map((child) => materialize(child, indent))
				if (branches.length === 0) return 'never'
				return branches.length === 1 ? branches[0]! : `(${branches.join(' | ')})`
			}
			switch (node.type) {
				case 'string':
					return 'string'
				case 'number':
				case 'integer':
					return 'number'
				case 'boolean':
					return 'boolean'
				case 'null':
					return 'null'
				case 'array': {
					const item =
						node.items && typeof node.items === 'object'
							? materialize(node.items as JsonSchema, indent)
							: ((this.#usesJsonValue = true), 'CommandJsonValue')
					return `readonly (${item})[]`
				}
				case 'object': {
					const properties =
						node.properties && typeof node.properties === 'object'
							? (node.properties as Record<string, JsonSchema>)
							: {}
					const required = new Set(Array.isArray(node.required) ? (node.required as string[]) : [])
					const entries = Object.entries(properties)
					const extra = node.additionalProperties
					const lines: string[] = []
					const childIndent = indent + '\t'
					const propTypes: string[] = []
					let hasOptional = false
					for (const [key, propSchema] of entries) {
						const optional = !required.has(key)
						if (optional) hasOptional = true
						const propType = materialize(propSchema, childIndent)
						propTypes.push(propType)
						const propDoc = comment(renderDocLines(propSchema), childIndent)
						lines.push(
							`${propDoc}${childIndent}readonly ${JSON.stringify(key)}${optional ? '?' : ''}: ${propType};`,
						)
					}
					if (extra !== false) {
						let indexType: string
						if (extra && typeof extra === 'object') {
							const extraType = materialize(extra as JsonSchema, childIndent)
							const unionParts = new Set<string>([extraType])
							for (const propType of propTypes) unionParts.add(propType)
							if (hasOptional) unionParts.add('undefined')
							indexType = [...unionParts].join(' | ')
						} else {
							this.#usesJsonValue = true
							indexType = 'CommandJsonValue | undefined'
						}
						lines.push(`${childIndent}readonly [key: string]: ${indexType};`)
					}
					if (lines.length === 0) return 'Record<string, never>'
					return `{\n${lines.join('\n')}\n${indent}}`
				}
				default:
					this.#usesJsonValue = true
					return 'CommandJsonValue'
			}
		}

		return materialize(root as JsonSchema, '\t\t')
	}

	get usesJsonValue(): boolean {
		return this.#usesJsonValue
	}

	get emittedTypes(): readonly string[] {
		return this.#emitted
	}
}

/**
 * Deterministically render self-contained TypeScript declarations for a CommandManifest or subset
 * of manifest members. Output depends only on `capnweb` types and requires zero Pluxel packages.
 */
export function renderCommandDeclarations(
	source:
		| CommandManifest
		| { readonly digest: string; readonly commands: readonly CommandManifestMember[] },
): string {
	const writer = new SchemaDeclarationWriter()
	const pathEntries: string[] = []

	for (const member of source.commands) {
		const prefix = pascalName(member.path.split('.'))
		const inputType = writer.renderSchema(member.inputSchema, prefix, 'Input')
		const outputType = writer.renderSchema(member.outputSchema, prefix, 'Output')
		const errorReasons = member.errorReasons?.length
			? member.errorReasons.map((reason) => JSON.stringify(reason)).join(' | ')
			: 'never'

		const docs = [member.description]
		if (member.annotations?.deprecated) docs.push('@deprecated')
		if (member.requiredContexts?.length) {
			docs.push(`Requires context: ${member.requiredContexts.join(', ')}`)
		}
		if (member.errorReasons?.length) {
			docs.push(`Error reasons: ${member.errorReasons.join(', ')}`)
		}

		pathEntries.push(
			`${comment(docs, '\t')}\treadonly ${JSON.stringify(member.path)}: {\n` +
				`\t\treadonly input: ${inputType};\n` +
				`\t\treadonly output: ${outputType};\n` +
				`\t\treadonly errorReasons: ${errorReasons};\n` +
				`\t};`,
		)
	}

	const sections: string[] = [
		"import type { RpcStub, RpcTarget } from 'capnweb';",
		'',
		`export type CommandManifestDigest = ${JSON.stringify(source.digest)};`,
	]

	if (writer.usesJsonValue) {
		sections.push(
			'',
			'export type CommandJsonValue = null | string | number | boolean | readonly CommandJsonValue[] | { readonly [key: string]: CommandJsonValue | undefined };',
		)
	}

	if (writer.emittedTypes.length > 0) {
		sections.push('', ...writer.emittedTypes)
	}

	sections.push(
		'',
		'export type CommandPathSpec = {',
		'\treadonly input: unknown;',
		'\treadonly output: unknown;',
		'\treadonly errorReasons?: string;',
		'};',
		'',
		'export type CommandPathMap = Readonly<Record<string, CommandPathSpec>>;',
		'',
		`export type CommandPaths = {\n${pathEntries.join('\n')}\n};`,
		'',
		"type CommandRpcInput<I> = Parameters<RpcStub<RpcTarget & { call(input: I): void }>['call']>[0];",
		"type CommandRpcOutput<O> = ReturnType<RpcStub<RpcTarget & { call(): O }>['call']>;",
		'',
		'export type CommandClient<Paths extends CommandPathMap = CommandPaths> = Disposable & {',
		'\tinvoke<Path extends keyof Paths & string>(',
		'\t\tpath: Path,',
		"\t\tinput: CommandRpcInput<Paths[Path]['input']>,",
		"\t): CommandRpcOutput<Paths[Path]['output']>;",
		'\tdup(): CommandClient<Paths>;',
		'\tonRpcBroken(callback: (error: unknown) => void): void;',
		'};',
		'',
	)

	return sections.join('\n')
}
