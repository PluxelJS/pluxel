import type { SecretInput } from '@pluxel/core'
import { cloneConfigValue } from '@pluxel/core/internal'
import type { StandardSchemaV1 } from '@standard-schema/spec'

export class InputBindingError extends Error {
	constructor(
		readonly code:
			| 'INVALID_BINDING'
			| 'MISSING_INPUT'
			| 'INVALID_INPUT'
			| 'FILE_READ_FAILED'
			| 'LITERAL_SECRET_IN_CONFIG'
			| 'SECRET_IN_PLAINTEXT_CONFIG',
		message: string,
		readonly path?: readonly string[],
	) {
		super(message)
		this.name = 'InputBindingError'
	}
}

const INPUT_REF: unique symbol = Symbol('Host input')
type EnvOptions = Readonly<{ format?: 'text' | 'json'; optional?: boolean }>
type FileOptions = Readonly<{
	format?: 'text' | 'json' | 'binary'
	optional?: boolean
	trimTrailingNewline?: boolean
}>

export type EnvValueRef = Readonly<{
	[INPUT_REF]: 'env'
	name: string
	options: EnvOptions
}>
export type FileValueRef = Readonly<{
	[INPUT_REF]: 'file'
	path: string
	options: FileOptions
}>
export type SecretValueRef<T = unknown> = Readonly<{ [INPUT_REF]: 'code'; value: T }>
export type InputValueRef = EnvValueRef | FileValueRef | SecretValueRef

function invalid(): never {
	throw new InputBindingError('INVALID_BINDING', 'Invalid external input declaration.')
}

function checkSource(name: string, options: FileOptions, file: boolean): void {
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
	if (options.trimTrailingNewline !== undefined && typeof options.trimTrailingNewline !== 'boolean')
		invalid()
}

export function fromEnv(name: string, options: EnvOptions = {}): EnvValueRef {
	checkSource(name, options, false)
	return Object.freeze({
		[INPUT_REF]: 'env' as const,
		name,
		options: Object.freeze({ ...options }),
	})
}

export function fromFile(path: string, options: FileOptions = {}): FileValueRef {
	checkSource(path, options, true)
	return Object.freeze({
		[INPUT_REF]: 'file' as const,
		path,
		options: Object.freeze({ ...options }),
	})
}

/** Explicitly supply a credential from memory without exposing the value in declaration metadata. */
export function fromSecret<T>(value: T): SecretValueRef<T> {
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

export type HostConfigDeclaration = Readonly<Record<string, unknown>>
type External = EnvValueRef | FileValueRef
type ConfigDeclarationValue<T> =
	T extends SecretInput<infer Input>
		? External | SecretValueRef<Input>
		: T extends
					| Date
					| ReadonlyMap<unknown, unknown>
					| ReadonlySet<unknown>
					| Blob
					| Uint8Array
					| readonly unknown[]
			? T | External
			: T extends object
				? ConfigDeclarationObject<T> | External
				: T | External
type ConfigDeclarationObject<T> = T extends object
	? { readonly [K in keyof T]?: ConfigDeclarationValue<T[K]> }
	: never
export type ConfigDeclarationInput<S extends StandardSchemaV1> = ConfigDeclarationObject<
	StandardSchemaV1.InferInput<S>
>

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
