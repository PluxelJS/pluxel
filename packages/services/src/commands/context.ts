import {
	CommandError,
	ContextRequiredError,
	DependencyError,
	Result,
	type CommandFailure,
} from '@pluxel/commands'
import { isSignalError } from '@pluxel/commands/internal'
import type { ArgvInput } from '@pluxel/commands/argv'
import {
	createCommandContextKey,
	isCommandContextKey,
	readCommandContextEntry,
	type CommandContextEntry,
	type CommandContextKey,
	type CommandContextValue,
} from '../internal/call-context'

export type { CommandContextEntry, CommandContextKey }

export function defineCommandContext<T>(
	name: string,
	options?: {
		readonly validate?: (value: unknown) => void
		readonly bind?: (value: T, run: { readonly signal: AbortSignal }) => T
		readonly mapError?: (error: unknown) => CommandFailure | undefined
	},
): CommandContextKey<T> {
	return createCommandContextKey(name, options)
}

type CommandCliSource = { readonly raw: ArgvInput; readonly route: string }

/** Server-side invocation options. Pass trusted entries from the authenticated ingress. */
export interface HostCommandCall {
	readonly signal?: AbortSignal
	/** Absolute Unix timestamp. */
	readonly deadlineMs?: number
	readonly cli?: CommandCliSource
	readonly context?: readonly CommandContextEntry[]
}

export interface HostCommandContext {
	readonly signal: AbortSignal
	readonly deadlineMs?: number
	readonly cli?: CommandCliSource
	get<T>(key: CommandContextKey<T>): T | undefined
}

export type ContextSpec = Readonly<Record<string, CommandContextKey<unknown>>>
type ReservedContextField = keyof HostCommandContext

export type ContextFields<C extends ContextSpec> = C & Partial<Record<ReservedContextField, never>>

export type ContextCallArgs<C extends ContextSpec> = keyof C extends never
	? [call?: HostCommandCall]
	: [call: HostCommandCall & { readonly context: readonly CommandContextEntry[] }]

type ContextValue<K extends CommandContextKey<unknown>> =
	K extends CommandContextKey<infer T> ? T : never

export type CommandHandlerContext<C extends ContextSpec> = HostCommandContext & {
	readonly [K in keyof C]: ContextValue<C[K]>
}

const callFields = new Set<PropertyKey>(['signal', 'deadlineMs', 'cli', 'context'])
const reservedFields = new Set<PropertyKey>(['signal', 'deadlineMs', 'cli', 'get'])
const emptyValues: readonly CommandContextValue[] = Object.freeze([])

export function compileContextFields(context: ContextSpec | undefined, command: string) {
	if (context === undefined) return []
	if (!context || typeof context !== 'object' || Array.isArray(context))
		throw new CommandError('COMMAND_CONFIG', 'Expected a command context mapping', {
			details: { command, field: 'context' },
		})
	return Reflect.ownKeys(context).map((field) => {
		const property = Object.getOwnPropertyDescriptor(context, field)!
		if (
			typeof field !== 'string' ||
			!field.trim() ||
			reservedFields.has(field) ||
			!property.enumerable ||
			!('value' in property) ||
			!isCommandContextKey(property.value)
		)
			throw new CommandError(
				'COMMAND_CONFIG',
				`Invalid command context property ${String(field)}`,
				{
					details: { command, field: 'context', path: [String(field)] },
				},
			)
		return [field, property.value] as const
	})
}

export type CompiledContextFields = ReturnType<typeof compileContextFields>

export function readCommandCall(call: HostCommandCall) {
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
	entries: readonly CommandContextEntry[] | undefined,
): readonly CommandContextValue[] {
	if (entries === undefined) return emptyValues
	if (!Array.isArray(entries)) throw new TypeError('Expected an array of command context entries')
	const values: CommandContextValue[] = []
	for (const entry of entries) {
		const value = readCommandContextEntry(entry)
		if (values.some(({ key }) => key === value.key))
			throw new TypeError(`Duplicate command context ${value.key.name}`)
		values.push(value)
	}
	return values
}

export function contextGetter(values: readonly CommandContextValue[]): HostCommandContext['get'] {
	return <T>(key: CommandContextKey<T>): T | undefined =>
		values.find((entry) => entry.key === key)?.value as T | undefined
}

export function requireContexts(
	fields: CompiledContextFields,
	values: readonly CommandContextValue[],
) {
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
	values: readonly CommandContextValue[],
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
				const mapped = options.mapError?.(error, (props) => new DependencyError(props))
				if (mapped !== undefined) return Result.err(mapped)
			}
		}
		throw error
	}
}
