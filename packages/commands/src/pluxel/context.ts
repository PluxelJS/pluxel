import { type CallContextEntry, type CallContextKey } from '@pluxel/core'
import {
	isCallContextKey,
	readCallContextEntry,
	type CallContextValue,
} from '@pluxel/core/internal'
import { Result } from 'better-result'
import { CommandConfigError, ContextRequiredError } from '../failures'
import { isSignalError } from '../internal/signal'
import type { ArgvInput } from '../argv/types'

type CommandCliSource = { readonly raw: ArgvInput; readonly route: string }

/** Server-side invocation options. Pass trusted entries from the authenticated ingress. */
export interface HostCommandCallOptions {
	readonly signal?: AbortSignal
	/** Absolute Unix timestamp. */
	readonly deadlineMs?: number
	readonly cli?: CommandCliSource
	readonly context?: readonly CallContextEntry[]
}

export interface HostCommandContext {
	readonly signal: AbortSignal
	readonly deadlineMs?: number
	readonly cli?: CommandCliSource
	get<T>(key: CallContextKey<T>): T | undefined
}

export type ContextSpec = Readonly<Record<string, CallContextKey<any>>>
type ReservedContextField = keyof HostCommandContext

export type ContextFields<C extends ContextSpec> = C & Partial<Record<ReservedContextField, never>>

export type ContextEntries = readonly CallContextEntry[]

type HasContext<Entries extends ContextEntries, Key> = Entries extends readonly [
	infer First,
	...infer Rest extends ContextEntries,
]
	? [First] extends [CallContextEntry<Key>]
		? true
		: HasContext<Rest, Key>
	: Entries extends readonly [...infer Rest extends ContextEntries, infer Last]
		? [Last] extends [CallContextEntry<Key>]
			? true
			: HasContext<Rest, Key>
		: false

type MissingContexts<C extends ContextSpec, Entries extends ContextEntries> = {
	[Field in keyof C]: HasContext<Entries, C[Field]> extends true ? never : Field
}[keyof C] &
	string

type MissingCallContexts<Keys extends string> = {
	readonly missingContextKeys: Keys
	readonly hint: 'Pass all required context entries as a tuple (use as const for a reused array)'
}

export type ContextCallArgs<
	C extends ContextSpec,
	Entries extends ContextEntries,
> = keyof C extends never
	? [call?: HostCommandCallOptions]
	: [
			call: HostCommandCallOptions & {
				readonly context: Entries &
					(NoInfer<MissingContexts<C, Entries>> extends never
						? unknown
						: MissingCallContexts<MissingContexts<C, NoInfer<Entries>>>)
			},
		]

type ContextValue<K extends CallContextKey<any>> = K extends CallContextKey<infer T> ? T : never

export type CommandHandlerContext<C extends ContextSpec> = HostCommandContext & {
	readonly [K in keyof C]: ContextValue<C[K]>
}

const callFields = new Set<PropertyKey>(['signal', 'deadlineMs', 'cli', 'context'])
const reservedFields = new Set<PropertyKey>(['signal', 'deadlineMs', 'cli', 'get'])
const emptyValues: readonly CallContextValue[] = Object.freeze([])

export function compileContextFields(
	context: ContextSpec | undefined,
): (readonly [string, CallContextKey<any>])[] {
	if (context === undefined) return []
	if (!context || typeof context !== 'object' || Array.isArray(context))
		throw new CommandConfigError({
			message: 'Expected a command context mapping',
			details: { field: 'context' },
		})
	return Reflect.ownKeys(context).map((field) => {
		const property = Object.getOwnPropertyDescriptor(context, field)!
		if (
			typeof field !== 'string' ||
			!field.trim() ||
			reservedFields.has(field) ||
			!property.enumerable ||
			!('value' in property) ||
			!isCallContextKey(property.value)
		)
			throw new CommandConfigError({
				message: `Invalid command context property ${String(field)}`,
				details: { field: 'context', path: [String(field)] },
			})
		return [field, property.value] as const
	})
}

export type CompiledContextFields = ReturnType<typeof compileContextFields>

export function readCommandCall(call: HostCommandCallOptions): {
	signal: AbortSignal | undefined
	deadlineMs: number | undefined
	cli: Readonly<{ route: string; raw: ArgvInput }> | undefined
	values: readonly CallContextValue[]
} {
	if (
		!call ||
		typeof call !== 'object' ||
		Array.isArray(call) ||
		Reflect.ownKeys(call).some((key) => !callFields.has(key))
	)
		throw new TypeError('Expected command invocation options (signal, deadlineMs, cli or context)')
	const { signal, deadlineMs, cli, context } = call
	if (signal !== undefined && !(signal instanceof AbortSignal))
		throw new TypeError('Invalid command signal')
	return { signal, deadlineMs, cli: readCli(cli), values: readEntries(context) }
}

function readCli(cli: CommandCliSource | undefined) {
	if (cli === undefined) return undefined
	const { raw, route } = cli
	const tokens = Array.isArray(raw) ? Object.freeze([...raw]) : undefined
	if (
		typeof route !== 'string' ||
		!route ||
		!(typeof raw === 'string' || tokens?.every((token) => typeof token === 'string'))
	)
		throw new TypeError('Invalid CLI invocation source')
	return Object.freeze({ route, raw: typeof raw === 'string' ? raw : tokens! })
}

function readEntries(
	entries: readonly CallContextEntry[] | undefined,
): readonly CallContextValue[] {
	if (entries === undefined) return emptyValues
	if (!Array.isArray(entries)) throw new TypeError('Expected an array of command context entries')
	const values: CallContextValue[] = []
	for (const entry of entries) {
		const value = readCallContextEntry(entry)
		if (values.some(({ key }) => key === value.key))
			throw new TypeError(`Duplicate command context ${value.key.name}`)
		values.push(value)
	}
	return values
}

export function contextGetter(values: readonly CallContextValue[]): HostCommandContext['get'] {
	return <T>(key: CallContextKey<T>): T | undefined =>
		values.find((entry) => entry.key === key)?.value as T | undefined
}

export function requireContexts(
	fields: CompiledContextFields,
	values: readonly CallContextValue[],
): Result<never, ContextRequiredError> | undefined {
	let missing: Set<string> | undefined
	for (const [, key] of fields) {
		if (!values.some((entry) => entry.key === key)) (missing ??= new Set()).add(key.name)
	}
	if (missing)
		return Result.err(
			new ContextRequiredError({
				message: 'Command requires trusted context',
				missing: Object.freeze([...missing].sort()),
			}),
		)
	return undefined
}

type CommandRun = Omit<HostCommandContext, 'get'>

export async function executeWithContext(
	fields: CompiledContextFields,
	values: readonly CallContextValue[],
	run: CommandRun,
	execute: (context: HostCommandContext) => unknown,
): Promise<unknown> {
	try {
		const bound =
			values.length > 0
				? values.map((entry) => {
						const { options, value } = entry
						return options.bind ? { ...entry, value: options.bind(value, run) } : entry
					})
				: values
		const get = contextGetter(bound)
		const context: HostCommandContext = { ...run, get }
		for (const [field, key] of fields)
			Object.defineProperty(context, field, { value: get(key), enumerable: true })
		return await execute(Object.freeze(context))
	} catch (error) {
		if (!isSignalError(run.signal, error)) {
			for (const { options } of values) {
				const mapped = options.mapError?.(error)
				if (mapped !== undefined) return Result.err(mapped)
			}
		}
		throw error
	}
}
