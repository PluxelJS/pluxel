import type { SecretInput } from '@pluxel/core'
import { cloneConfigValue } from '@pluxel/core/internal'
import type { StandardSchemaV1 } from '@standard-schema/spec'

export class InputBindingError extends Error {
	override readonly name = 'InputBindingError'
	constructor(
		readonly code:
			| 'invalid_binding'
			| 'missing_input'
			| 'invalid_input'
			| 'file_read_failed'
			| 'literal_secret_in_config'
			| 'secret_in_plaintext_config',
		message: string,
		readonly path?: readonly string[],
	) {
		super(message)
	}
}

const INPUT_REF: unique symbol = Symbol('Host input')
declare const INPUT_FORMAT: unique symbol
declare const INFERRED_INPUT_FORMAT: unique symbol

export type EnvInputFormat = 'text' | 'json'
export type FileInputFormat = EnvInputFormat | 'binary'
type EnvRefFormat = EnvInputFormat | typeof INFERRED_INPUT_FORMAT
type FileRefFormat = FileInputFormat | typeof INFERRED_INPUT_FORMAT

export type EnvOptions = Readonly<{ format?: EnvInputFormat; optional?: boolean }>
export type FileTextOptions = Readonly<{
	format?: 'text'
	trimTrailingNewline?: boolean
	optional?: boolean
}>
export type FileStructuredOptions = Readonly<{
	format: 'json' | 'binary'
	trimTrailingNewline?: never
	optional?: boolean
}>
export type FileOptions = FileTextOptions | FileStructuredOptions

export type EnvValueRef<Format extends EnvRefFormat = EnvRefFormat> = Readonly<{
	[INPUT_REF]: 'env'
	[INPUT_FORMAT]?: Format
	name: string
	options: EnvOptions
}>
export type FileValueRef<Format extends FileRefFormat = FileRefFormat> = Readonly<{
	[INPUT_REF]: 'file'
	[INPUT_FORMAT]?: Format
	path: string
	options: FileOptions
}>
/** @internal File reference accepted by JSON config layers (`format` omitted without `trimTrailingNewline`, or `format: 'json'`). */
export type JsonFileValueRef = FileValueRef<'json' | typeof INFERRED_INPUT_FORMAT>
export type SecretValueRef<T = unknown> = Readonly<{ [INPUT_REF]: 'code'; value: T }>
export type InputValueRef = EnvValueRef | FileValueRef | SecretValueRef

function invalid(message = 'Invalid external input declaration.'): never {
	throw new InputBindingError('invalid_binding', message)
}

function checkSource(
	name: string,
	options: { format?: FileOptions['format']; optional?: boolean; trimTrailingNewline?: boolean },
	file: boolean,
): void {
	const kind = file ? 'fromFile()' : 'fromEnv()'
	if (typeof name !== 'string' || !name.trim() || name.includes('\0'))
		invalid(`${kind} requires a non-empty ${file ? 'file path' : 'environment variable name'}.`)
	if (!file && !/^[A-Za-z_][A-Za-z_0-9]*$/.test(name))
		invalid(`fromEnv() variable name must be a valid identifier: ${name}.`)
	if (
		!options ||
		typeof options !== 'object' ||
		![Object.prototype, null].includes(Object.getPrototypeOf(options))
	)
		invalid(`${kind} options must be a plain object.`)
	for (const key of Reflect.ownKeys(options)) {
		const prop = Object.getOwnPropertyDescriptor(options, key)!
		if (!prop.enumerable || !('value' in prop))
			invalid(`${kind} options.${String(key)} must be an enumerable data property.`)
		if (key !== 'format' && key !== 'optional' && !(file && key === 'trimTrailingNewline'))
			invalid(`${kind} does not support option ${String(key)}.`)
	}
	if (
		options.format !== undefined &&
		!['text', 'json', ...(file ? ['binary'] : [])].includes(options.format)
	)
		invalid(`${kind} format must be ${file ? "'text', 'json', or 'binary'" : "'text' or 'json'"}.`)
	if (options.optional !== undefined && typeof options.optional !== 'boolean')
		invalid(`${kind} options.optional must be a boolean.`)
	if (options.trimTrailingNewline !== undefined) {
		if (options.format === 'json' || options.format === 'binary')
			invalid('trimTrailingNewline requires text format or an omitted format.')
		if (typeof options.trimTrailingNewline !== 'boolean')
			invalid('fromFile() options.trimTrailingNewline must be a boolean.')
	}
}

export function fromEnv(
	name: string,
	options?: EnvOptions & { readonly format?: undefined },
): EnvValueRef<typeof INFERRED_INPUT_FORMAT>
export function fromEnv<Format extends EnvInputFormat>(
	name: string,
	options: EnvOptions & { readonly format: Format },
): EnvValueRef<Format>
export function fromEnv(name: string, options: EnvOptions | undefined): EnvValueRef
export function fromEnv(name: string, options: EnvOptions = {}): EnvValueRef {
	checkSource(name, options, false)
	return Object.freeze({
		[INPUT_REF]: 'env' as const,
		name,
		options: Object.freeze({ ...options }),
	})
}

export function fromFile(
	path: string,
	options?: Readonly<{ format?: undefined; trimTrailingNewline?: undefined; optional?: boolean }>,
): FileValueRef<typeof INFERRED_INPUT_FORMAT>
export function fromFile(
	path: string,
	options: Readonly<{ format?: 'text'; trimTrailingNewline: boolean; optional?: boolean }>,
): FileValueRef<'text'>
export function fromFile<Format extends FileInputFormat>(
	path: string,
	options: FileOptions & { readonly format: Format },
): FileValueRef<Format>
export function fromFile(
	path: string,
	options: FileTextOptions,
): FileValueRef<'text' | typeof INFERRED_INPUT_FORMAT>
export function fromFile(path: string, options: FileOptions | undefined): FileValueRef
export function fromFile(path: string, options: FileOptions = {}): FileValueRef {
	checkSource(path, options, true)
	return Object.freeze({
		[INPUT_REF]: 'file' as const,
		path,
		options: Object.freeze({ ...options }),
	})
}

type IsAny<T> = 0 extends 1 & T ? true : false
type IsExactly<T, Value> =
	(<U>() => U extends T ? 1 : 2) extends <U>() => U extends Value ? 1 : 2 ? true : false
type HasUndefined<T> = T extends unknown ? IsExactly<T, undefined> : never

type HasInputRef<T, Depth extends 0[] = []> =
	IsAny<T> extends true
		? false
		: T extends null | undefined
			? false
			: T extends InputValueRef
				? true
				: Depth['length'] extends 10
					? false
					: T extends readonly (infer Item)[] | ReadonlySet<infer Item>
						? HasInputRef<Item, [...Depth, 0]>
						: T extends ReadonlyMap<infer Key, infer Value>
							? HasInputRef<Key | Value, [...Depth, 0]>
							: T extends Date | Uint8Array | Blob
								? false
								: T extends object
									? { [K in keyof T]-?: HasInputRef<T[K], [...Depth, 0]> }[keyof T]
									: false

/** Explicitly supply a credential from memory without exposing the value in declaration metadata. */
export function inlineSecret<T>(
	value: T & (true extends HasUndefined<NoInfer<T>> | HasInputRef<NoInfer<T>> ? never : unknown),
): SecretValueRef<T> {
	if (value === undefined) invalid('inlineSecret() requires a defined value.')
	const snapshot = cloneConfigValue(value) as T
	return Object.freeze(
		Object.defineProperty({ [INPUT_REF]: 'code' as const }, 'value', {
			get: () => cloneConfigValue(snapshot),
		}),
	) as SecretValueRef<T>
}

export function inputRef(input: unknown): InputValueRef | undefined {
	return input && typeof input === 'object' && Object.hasOwn(input, INPUT_REF)
		? (input as InputValueRef)
		: undefined
}
export function inputRefKind<T extends InputValueRef>(input: T): T[typeof INPUT_REF] {
	return input[INPUT_REF]
}

// An absent binding tag also lets TypeScript contextually type discriminated config objects.
type NonBinding = { readonly [INPUT_REF]?: undefined }
type LiteralAtom = Date | Uint8Array | Blob
type LiteralValue =
	| string
	| number
	| bigint
	| boolean
	| null
	| undefined
	| LiteralAtom
	| ReadonlyMap<LiteralValue, LiteralValue>
	| ReadonlySet<LiteralValue>
	| readonly LiteralValue[]
	| ({ readonly [key: string]: LiteralValue } & NonBinding)

// Dynamic portable declarations still need to rule out file refs nested in their objects.
type PortableConfigValue = LiteralValue | EnvValueRef | SecretValueRef | PortableConfigObject
type PortableConfigObject = { readonly [key: string]: PortableConfigValue } & NonBinding

export type HostConfigDeclaration<AllowFile extends boolean = true> = AllowFile extends false
	? PortableConfigObject
	: Readonly<Record<string, unknown>> & NonBinding

type FileRef<AllowFile extends boolean, Format extends FileRefFormat> = AllowFile extends false
	? never
	: FileValueRef<Format>
type TextConfigRef<AllowFile extends boolean> = EnvValueRef | FileRef<AllowFile, EnvRefFormat>
type JsonConfigRef<AllowFile extends boolean> =
	| EnvValueRef<'json' | typeof INFERRED_INPUT_FORMAT>
	| FileRef<AllowFile, 'json' | typeof INFERRED_INPUT_FORMAT>
type ConfigRef<T, AllowFile extends boolean> = true extends IsAny<T> | IsExactly<T, unknown>
	? EnvValueRef | FileRef<AllowFile, FileRefFormat>
	: T extends null | undefined
		? IsExactly<T, undefined> extends true
			? never
			: JsonConfigRef<AllowFile>
		: T extends Uint8Array
			? FileRef<AllowFile, 'binary'>
			: T extends string
				? TextConfigRef<AllowFile>
				: JsonConfigRef<AllowFile>

type ConfigDeclarationValue<T, AllowFile extends boolean> = true extends
	| IsAny<T>
	| IsExactly<T, unknown>
	? AllowFile extends false
		? PortableConfigValue
		: T
	: T extends null | undefined
		? T | ConfigRef<T, AllowFile>
		: T extends SecretInput<infer Input>
			? ConfigRef<Input, AllowFile> | SecretValueRef<Input>
			: T extends
						| LiteralAtom
						| ReadonlyMap<unknown, unknown>
						| ReadonlySet<unknown>
						| readonly unknown[]
				? (AllowFile extends false ? T & LiteralValue : T) | ConfigRef<T, AllowFile>
				: T extends object
					? ConfigDeclarationObject<T, AllowFile> | ConfigRef<T, AllowFile>
					: T | ConfigRef<T, AllowFile>

type ConfigDeclarationObject<T, AllowFile extends boolean> = true extends
	| IsAny<T>
	| IsExactly<T, unknown>
	? HostConfigDeclaration<AllowFile>
	: T extends object
		? { readonly [K in keyof T]?: ConfigDeclarationValue<T[K], AllowFile> } & NonBinding
		: never

export type ConfigDeclarationInput<T, AllowFile extends boolean = true> = [T] extends [never]
	? never
	: T extends StandardSchemaV1
		? ConfigDeclarationObject<StandardSchemaV1.InferInput<T>, AllowFile>
		: ConfigDeclarationObject<T, AllowFile>

type EnvRecord = Readonly<Record<string, string | undefined>>
const emptyEnv: EnvRecord = Object.freeze(Object.create(null))

export function captureEnv(input?: EnvRecord, previous?: EnvRecord): EnvRecord {
	if (input === undefined) return emptyEnv
	if (input === previous) return previous
	if (Object.prototype.toString.call(input) !== '[object Object]')
		throw new TypeError('[host] env must be a record of strings')
	const keys = Reflect.ownKeys(input)
	if (keys.length === 0) return emptyEnv
	let match = previous && Object.keys(previous).length === keys.length ? previous : undefined
	for (const key of keys) {
		const property = Object.getOwnPropertyDescriptor(input, key)!
		if (
			typeof key !== 'string' ||
			!property.enumerable ||
			!('value' in property) ||
			(property.value !== undefined && typeof property.value !== 'string')
		)
			throw new TypeError(
				'[host] env requires enumerable string keys and string or undefined values',
			)
		if (match && (!Object.hasOwn(match, key) || property.value !== match[key])) match = undefined
	}
	return match ?? Object.freeze(Object.assign(Object.create(null), input))
}
