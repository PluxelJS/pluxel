import { existsSync } from 'node:fs'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import {
	API,
	DiagnosticCategory,
	ElementFlags,
	NodeBuilderFlags,
	SignatureKind,
	SymbolFlags,
	TypeFlags,
	type Checker,
	type Project,
	type Symbol as TypeSymbol,
	type Type,
} from 'typescript/unstable/sync'
import {
	isInterfaceDeclaration,
	isParameterDeclaration,
	isPropertyDeclaration,
	isPropertySignatureDeclaration,
	isTypeAliasDeclaration,
	SyntaxKind,
} from 'typescript/unstable/ast'
import { readDocumentation } from '../control/public-members'

/** Command paths from the manifest computed by the static API. */
export interface CommandSdkMember {
	readonly path: readonly string[]
	readonly description: string
	readonly requiredContexts?: readonly string[]
}

export function openCommandSdkProject(options: {
	root: string
	entry: string
	exportName: string
	tsconfig: string | false | undefined
	probeName: string
}): {
	tsconfig: string | false
	conditions: string[]
	files: string[]
	readSource(file: string): string | undefined
	render(members: readonly CommandSdkMember[]): string
	[Symbol.dispose](): void
} {
	const rootConfig = resolve(options.root, 'tsconfig.json')
	const inherited =
		options.tsconfig === false
			? undefined
			: options.tsconfig || (existsSync(rootConfig) ? rootConfig : undefined)
	const config = resolve(inherited ? dirname(inherited) : options.root, `${options.probeName}.json`)
	const probe = resolve(dirname(options.entry), `${options.probeName}.mts`)
	const virtual = new Map<string, string>()
	const api = new API({
		cwd: options.root,
		fs: {
			readFile: (path) => virtual.get(path),
			fileExists: (path) => (virtual.has(path) ? true : undefined),
		},
	})
	let snapshot: ReturnType<API['updateSnapshot']> | undefined
	try {
		const author = inherited && api.parseConfigFile(inherited)
		const ambient = author?.fileNames.filter((file) => /\.d\.[cm]?ts$/.test(file)) ?? []
		const conditions = [
			...new Set([
				...((author?.options.customConditions as string[] | undefined) ?? []),
				'@pluxel/hmr',
				'@pluxel/source',
			]),
		]
		virtual.set(
			config,
			JSON.stringify({
				...(inherited && { extends: inherited }),
				files: [probe, ...ambient],
				include: [],
				compilerOptions: {
					target: 'ESNext',
					module: 'ESNext',
					moduleResolution: 'Bundler',
					customConditions: conditions,
					strict: true,
					strictNullChecks: true,
					exactOptionalPropertyTypes: true,
					allowImportingTsExtensions: true,
					experimentalDecorators: true,
					skipLibCheck: true,
					noEmit: true,
					composite: false,
					incremental: false,
				},
			}),
		)
		virtual.set(
			probe,
			`import type * as contract from ${JSON.stringify(options.entry)}
import type { CapnwebCommandApi, CapnwebCommandErrors } from '@pluxel/commands/capnweb'
type Definition = (typeof contract)[${JSON.stringify(options.exportName)}]
export type ClientApi = CapnwebCommandApi<Definition>
export type ClientErrors = CapnwebCommandErrors<Definition>
`,
		)
		snapshot = api.updateSnapshot({ openProjects: [config] })
		const project = snapshot.getProject(config)
		if (!project) throw new TypeError('Native TypeScript could not open the command SDK project')
		const { program, checker } = project
		const sourceFiles = new Set(program.getSourceFileNames().filter((file) => !virtual.has(file)))
		const localFiles = [...sourceFiles].filter((file) => !file.split(sep).includes('node_modules'))
		const authored = localFiles
			.filter((file) => {
				const path = relative(options.root, file)
				return !isAbsolute(path) && !path.startsWith('..' + sep)
			})
			.sort()
		const diagnostics = [...program.getProgramDiagnostics()]
		for (const file of new Set([probe, options.entry, ...authored])) {
			diagnostics.push(
				...program.getSyntacticDiagnostics(file),
				...program.getSemanticDiagnostics(file),
			)
		}
		const errors = diagnostics.filter(({ category }) => category === DiagnosticCategory.Error)
		if (errors.length > 0) {
			const messages = errors.map(({ code, text, fileName, pos }) => {
				const file = fileName && program.getSourceFile(fileName)
				if (!file) return `TS${code}: ${text}`
				const { line, character } = file.getLineAndCharacterOfPosition(pos)
				return `${relative(options.root, file.fileName)}:${line + 1}:${character + 1} TS${code}: ${text}`
			})
			throw new TypeError(`Could not resolve the static command API\n${messages.join('\n')}`)
		}
		const probeFile = program.getSourceFile(probe)
		const module = probeFile && checker.getSymbolAtLocation(probeFile)
		const projectType = (name: string) => {
			const symbol = module && checker.getMemberInModuleExports(module, name)
			const type = symbol && checker.getDeclaredTypeOfSymbol(symbol)
			return validType(type, name)
		}
		const named = new Map<number, TypeSymbol>()
		for (const path of authored) {
			const file = program.getSourceFile(path)
			for (const node of file?.statements ?? []) {
				if (!isTypeAliasDeclaration(node) && !isInterfaceDeclaration(node)) continue
				const symbol = checker.getSymbolAtLocation(node.name)
				if (!symbol) continue
				const type = checker.getDeclaredTypeOfSymbol(symbol)
				if (type.isObjectType() || type.isUnionType() || type.isIntersectionType())
					if (!named.has(type.id)) named.set(type.id, symbol)
			}
		}
		const clientApi = projectType('ClientApi')
		const clientErrors = projectType('ClientErrors')
		const openSnapshot = snapshot
		return {
			tsconfig: inherited ?? (false as const),
			conditions,
			files: inherited ? [...localFiles, inherited] : localFiles,
			// Manifest evaluation bundles the same source files that produced these types.
			readSource(file: string) {
				return sourceFiles.has(file) ? program.getSourceFile(file)?.text : undefined
			},
			render(members: readonly CommandSdkMember[]) {
				return renderCommandSdk(project, clientApi, clientErrors, members, named)
			},
			[Symbol.dispose]() {
				try {
					openSnapshot.dispose()
				} finally {
					api.close()
				}
			},
		}
	} catch (error) {
		try {
			snapshot?.dispose()
		} finally {
			api.close()
		}
		throw error
	}
}

function validType(type: Type | undefined, location: string): Type {
	if (!type || type.isErrorType())
		throw new TypeError(`Cannot resolve the command wire type at ${location}`)
	return type
}

function signature(checker: Checker, type: Type, location: string) {
	const calls = checker.getSignaturesOfType(type, SignatureKind.Call)
	if (calls.length !== 1) throw new TypeError(`Expected a single call signature at ${location}`)
	return calls[0]!
}

function renderCommandSdk(
	{ checker }: Project,
	api: Type,
	errors: Type,
	members: readonly CommandSdkMember[],
	named: ReadonlyMap<number, TypeSymbol>,
): string {
	const types = new WireDeclarations(checker, named)
	const property = (owner: Type, key: string, location: string) => {
		const symbol = checker.getPropertyOfType(owner, key)
		return validType(symbol && checker.getTypeOfSymbol(symbol), location)
	}
	function renderTree(
		target: Type,
		failures: Type,
		entries: readonly CommandSdkMember[],
		depth: number,
	) {
		const apiMembers: string[] = []
		const errorMembers: string[] = []
		for (const [segment, children] of Map.groupBy(entries, ({ path }) => path[depth]!)) {
			const member = children[0]!
			const location = member.path.slice(0, depth + 1).join('.')
			const key = JSON.stringify(segment)
			const value = property(target, segment, location)
			const failure = property(failures, segment, location + ' errors')
			if (member.path.length > depth + 1) {
				const nested = renderTree(value, failure, children, depth + 1)
				apiMembers.push(
					'readonly ' + key + ': RpcTarget & {\n' + nested.apiMembers.join('\n') + '\n};',
				)
				errorMembers.push('readonly ' + key + ': {\n' + nested.errorMembers.join('\n') + '\n};')
				continue
			}

			const call = signature(checker, value, location)
			const input = validType(checker.getParameterType(call, 0), location + ' input')
			const promise = checker.getReturnTypeOfSignature(call)
			const output = validType(
				promise?.isTypeReference() && promise.getSymbol()?.name === 'Promise'
					? checker.getTypeArguments(promise)[0]
					: undefined,
				location + ' output',
			)
			const docs = [member.description]
			if (member.requiredContexts?.length)
				docs.push('Requires context: ' + member.requiredContexts.join(', '))
			apiMembers.push(
				comment(docs.join('\n\n')) +
					'readonly ' +
					key +
					': (input: ' +
					types.write(input, location, 'Input') +
					') => Promise<' +
					types.write(output, location, 'Output') +
					'>;',
			)
			errorMembers.push('readonly ' + key + ': ' + types.write(failure, location, 'Failure') + ';')
		}
		return { apiMembers, errorMembers }
	}
	const { apiMembers, errorMembers } = renderTree(api, errors, members, 0)
	return [
		"import type { RpcTarget } from 'capnweb';",
		...types.declarations(),
		`export interface AppCommands extends RpcTarget {\n${apiMembers.join('\n')}\n}`,
		`export interface AppCommandErrors {\n${errorMembers.join('\n')}\n}`,
		'',
	].join('\n')
}

function comment(text: string | undefined): string {
	return text
		? `/**\n${text
				.replaceAll('*/', '* /')
				.split(/\r?\n/)
				.map((line) => ` * ${line}`)
				.join('\n')}\n */\n`
		: ''
}

function documentation(symbol: TypeSymbol): string | undefined {
	return readDocumentation(
		symbol.declarations.flatMap((handle) => {
			const node = handle.resolve()
			return node ? [node] : []
		}),
		false,
	)
}

function identifier(value: string): boolean {
	return /^[$_\p{ID_Start}][$_\p{ID_Continue}\u200c\u200d]*$/u.test(value)
}

function typeName(location: string, role: string): string {
	return (
		'Command' +
		location
			.split(/[^a-zA-Z0-9]+/)
			.map((part) => part.slice(0, 1).toUpperCase() + part.slice(1))
			.join('') +
		role
	)
}

// Native TypeScript 7 exposes mapped-property check flags numerically. Its Readonly flag is 1 << 3.
const readonlyCheckFlag = 1 << 3

/** Materialize the compiler's concrete types. Named and recursive types get a local declaration. */
class WireDeclarations {
	readonly #active = new Set<number>()
	readonly #aliases = new Map<
		number,
		{ type: Type; name: string; location: string; role: string; docs?: string }
	>()
	readonly #names = new Set([
		'AppCommands',
		'AppCommandErrors',
		'RpcTarget',
		'Promise',
		'Array',
		'ReadonlyArray',
	])

	constructor(
		readonly checker: Checker,
		readonly named: ReadonlyMap<number, TypeSymbol>,
	) {}

	write(type: Type, location: string, role: string): string {
		const alias = this.#aliases.get(type.id)
		if (alias) return alias.name
		const symbol = this.named.get(type.id) ?? type.getAliasSymbol() ?? type.getSymbol()
		const declared =
			symbol &&
			identifier(symbol.name) &&
			!symbol.name.startsWith('__') &&
			symbol.declarations.some(
				({ kind }) =>
					kind === SyntaxKind.TypeAliasDeclaration || kind === SyntaxKind.InterfaceDeclaration,
			) &&
			(!type.isTypeReference() || !this.checker.isArrayType(type)) &&
			type.getAliasTypeArguments().length === 0 &&
			(type.isObjectType() || type.isUnionType() || type.isIntersectionType())
		if (declared || this.#active.has(type.id)) {
			const preferred = declared ? symbol.name : typeName(location, role)
			let name = preferred
			for (let i = 2; this.#names.has(name); i++) name = `${preferred}${i}`
			this.#names.add(name)
			this.#aliases.set(type.id, {
				type,
				name,
				location,
				role,
				docs: declared ? documentation(symbol) : undefined,
			})
			return name
		}
		const shape = this.#shape(type, location, role)
		return this.#aliases.get(type.id)?.name ?? shape
	}

	*declarations(): Iterable<string> {
		for (const { type, name, location, role, docs } of this.#aliases.values()) {
			yield `${comment(docs)}type ${name} = ${this.#shape(type, location, role)};`
		}
	}

	#shape(type: Type, location: string, role: string): string {
		validType(type, location)
		const checker = this.checker
		const render = (child: Type) => this.write(child, location, role)
		this.#active.add(type.id)
		try {
			if (type.flags & TypeFlags.Boolean) return 'boolean'
			if (type.isUnionType() || type.isIntersectionType())
				return `(${type
					.getTypes()
					.map(render)
					.join(type.isUnionType() ? ' | ' : ' & ')})`
			if (type.isTypeReference()) {
				const target = type.getTarget()
				if (target.isTupleType()) {
					const elements = checker.getTypeArguments(type).map((element, index) => {
						const flags = target.elementFlags[index]!
						if (flags & ElementFlags.Optional)
							return `(${this.#optional(element, location, role)})?`
						if (flags & ElementFlags.Rest) return `...Array<${render(element)}>`
						if (flags & ElementFlags.Variadic) return `...${render(element)}`
						return render(element)
					})
					return `${target.readonly ? 'readonly ' : ''}[${elements.join(', ')}]`
				}
				const array = target.getSymbol()?.name
				if (array === 'Array' || array === 'ReadonlyArray') {
					const element = validType(checker.getTypeArguments(type)[0], location)
					return `${array}<${render(element)}>`
				}
			}
			if (type.isObjectType()) {
				if (checker.getSignaturesOfType(type, SignatureKind.Call).length > 0)
					throw new TypeError(`Functions are not command wire data at ${location}`)
				const fields = checker.getPropertiesOfType(type).map((symbol) => {
					if (symbol.escapedName.startsWith('__@'))
						throw new TypeError(`Symbol property is not command wire data at ${location}`)
					const label = `${location}.${symbol.name}`
					const value = validType(checker.getTypeOfSymbol(symbol), label)
					const optional = Boolean(symbol.flags & SymbolFlags.Optional)
					const readonly =
						Boolean(symbol.checkFlags & readonlyCheckFlag) ||
						symbol.declarations.some((handle) => {
							const declaration = handle.resolve()
							return (
								declaration &&
								(isPropertyDeclaration(declaration) ||
									isPropertySignatureDeclaration(declaration) ||
									isParameterDeclaration(declaration)) &&
								declaration.modifiers?.some(({ kind }) => kind === SyntaxKind.ReadonlyKeyword)
							)
						})
					return `${comment(documentation(symbol))}${readonly ? 'readonly ' : ''}${JSON.stringify(symbol.name)}${optional ? '?' : ''}: ${optional ? this.#optional(value, label, role) : this.write(value, label, role)};`
				})
				for (const index of checker.getIndexInfosOfType(type))
					fields.push(
						`${index.isReadonly ? 'readonly ' : ''}[key: ${render(index.keyType)}]: ${render(index.valueType)};`,
					)
				return `{\n${fields.join('\n')}\n}`
			}
			if (type.isStringLiteralType() || type.isNumberLiteralType())
				return JSON.stringify(type.value)
			if (type.isIntrinsicType() || type.isTemplateLiteralType())
				return checker.typeToString(
					type,
					undefined,
					NodeBuilderFlags.NoTruncation | NodeBuilderFlags.InTypeAlias,
				)
			throw new TypeError(
				`Unsupported command wire type at ${location}: ${checker.typeToString(type)}`,
			)
		} finally {
			this.#active.delete(type.id)
		}
	}

	#optional(type: Type, location: string, role: string): string {
		// A missing property gets a distinct compiler type. Preserve explicit undefined under exactOptionalPropertyTypes.
		const undefinedId = this.checker.getUndefinedType().id
		const values = type.isUnionType() ? type.getTypes() : [type]
		return (
			values
				.filter((part) => !(part.flags & TypeFlags.Undefined) || part.id === undefinedId)
				.map((part) => this.write(part, location, role))
				.join(' | ') || 'never'
		)
	}
}
