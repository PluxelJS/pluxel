import type { CompositeConfigSchema, SecretInput } from '@pluxel/core'
import type { ConfigSchemaCarrier, CONFIG_SCHEMA } from '@pluxel/core/toolchain'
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

export type EnvInputFormat = 'auto' | 'text' | 'json'
export type FileInputFormat = EnvInputFormat | 'binary'

type EnvOptions = Readonly<{ format?: Exclude<EnvInputFormat, 'auto'>; optional?: boolean }>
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
type FileOptions = FileTextOptions | FileStructuredOptions

export type EnvValueRef<Format extends EnvInputFormat = EnvInputFormat> = Readonly<{
	[INPUT_REF]: 'env'
	[INPUT_FORMAT]?: Format
	name: string
	options: EnvOptions
}>
export type FileValueRef<Format extends FileInputFormat = FileInputFormat> = Readonly<{
	[INPUT_REF]: 'file'
	[INPUT_FORMAT]?: Format
	path: string
	options: FileOptions
}>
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
	if (typeof name !== 'string' || !name.trim() || name.includes('\0')) invalid()
	if (!file && !/^[A-Za-z_][A-Za-z_0-9]*$/.test(name)) invalid()
	if (!options || ![Object.prototype, null].includes(Object.getPrototypeOf(options))) invalid()
	for (const key of Reflect.ownKeys(options)) {
		const prop = Object.getOwnPropertyDescriptor(options, key)!
		if (
			!prop.enumerable ||
			!('value' in prop) ||
			(key !== 'format' && key !== 'optional' && !(file && key === 'trimTrailingNewline'))
		)
			invalid()
	}
	if (
		options.format !== undefined &&
		!['text', 'json', ...(file ? ['binary'] : [])].includes(options.format)
	)
		invalid()
	if (options.optional !== undefined && typeof options.optional !== 'boolean') invalid()
	if (options.trimTrailingNewline !== undefined) {
		if (options.format === 'json' || options.format === 'binary')
			invalid('trimTrailingNewline requires text format or an omitted format.')
		if (typeof options.trimTrailingNewline !== 'boolean') invalid()
	}
}

export function fromEnv(
	name: string,
	options?: EnvOptions & { readonly format?: undefined },
): EnvValueRef<'auto'>
export function fromEnv<Format extends Exclude<EnvInputFormat, 'auto'>>(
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
	options?: FileTextOptions & { readonly format?: undefined },
): FileValueRef<'auto'>
export function fromFile<Format extends Exclude<FileInputFormat, 'auto'>>(
	path: string,
	options: FileOptions & { readonly format: Format },
): FileValueRef<Format>
export function fromFile(path: string, options: FileTextOptions): FileValueRef<'auto' | 'text'>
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
export function fromSecret<T>(
	value: T & (true extends HasUndefined<NoInfer<T>> | HasInputRef<NoInfer<T>> ? never : unknown),
): SecretValueRef<T> {
	if (value === undefined) invalid('fromSecret() requires a defined value.')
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

type FileRef<AllowFile extends boolean, Format extends FileInputFormat> = AllowFile extends false
	? never
	: FileValueRef<Format>
type TextConfigRef<AllowFile extends boolean> = EnvValueRef | FileRef<AllowFile, EnvInputFormat>
type JsonConfigRef<AllowFile extends boolean> =
	| EnvValueRef<'auto' | 'json'>
	| FileRef<AllowFile, 'auto' | 'json'>
type ConfigRef<T, AllowFile extends boolean> = true extends IsAny<T> | IsExactly<T, unknown>
	? EnvValueRef | FileRef<AllowFile, FileInputFormat>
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

export type ConfigDeclarationInput<
	S extends ConfigSchemaCarrier[typeof CONFIG_SCHEMA],
	AllowFile extends boolean = true,
> = S extends StandardSchemaV1
	? ConfigDeclarationObject<StandardSchemaV1.InferInput<S>, AllowFile>
	: S extends CompositeConfigSchema<infer Owner, infer Parts>
		? ([Owner] extends [never] ? NonBinding : ConfigDeclarationInput<Owner, AllowFile>) & {
				readonly [
					K in keyof Parts as [Parts[K][typeof CONFIG_SCHEMA]] extends [never] ? never : K
				]?: ConfigDeclarationInput<Parts[K][typeof CONFIG_SCHEMA], AllowFile>
			}
		: never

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
