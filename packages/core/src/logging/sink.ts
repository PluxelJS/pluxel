import { compareLogLevel, type LogLevel, type LogRecord, type Sink } from '@logtape/logtape'
import {
	formatPluginNodeReference,
	parsePluginNodeAddress,
	type PluginNodeAddress,
} from '../plugins/runtime/identity'
import { formatPluginNodeStandaloneLabel } from '../plugins/runtime/plugin-label'
import { readPluginLogIdentity } from './categories'
import { captureCaller, formatLogName, isReservedLogProperty } from './host'
import type { RuntimeLogError, RuntimeLogLine } from './protocol'
import { toPortableLogValue } from './serialization'
import { assertCustomLogStreamId, type RuntimeLogStoreRegistry } from './store'

type RuntimeLogSinkCaps = {
	/** Max chars for the derived `msg` (primary list). Defaults to 4000. */
	maxMsgChars?: number
	/** Max structured message parts to keep. Defaults to 16. */
	maxMessageParts?: number
	/** Max chars per message string part. Defaults to 4000. */
	maxMessagePartChars?: number
	/** Max number of `props` keys to persist (after hidden/redact filtering). Defaults to 80. */
	maxPropsKeys?: number
}

const DEFAULT_CAPS: Required<RuntimeLogSinkCaps> = {
	maxMsgChars: 4000,
	maxMessageParts: 16,
	maxMessagePartChars: 4000,
	maxPropsKeys: 80,
}

function clampInt(n: unknown, fallback: number, min: number, max: number): number {
	if (typeof n !== 'number' || !Number.isFinite(n)) return fallback
	const v = Math.floor(n)
	return Math.min(max, Math.max(min, v))
}

function sanitizeMessageParts(
	message: readonly unknown[],
	seen: WeakSet<object>,
	caps: Required<RuntimeLogSinkCaps>,
): unknown[] | undefined {
	if (message.length === 0) return undefined
	const n = Math.min(message.length, caps.maxMessageParts)
	const out = Array<unknown>(n)
	for (let i = 0; i < n; i++) {
		const part = message[i]
		if (typeof part === 'string')
			out[i] =
				part.length > caps.maxMessagePartChars
					? `${part.slice(0, caps.maxMessagePartChars)}…`
					: part
		else if (typeof part === 'number' || typeof part === 'boolean' || typeof part === 'bigint')
			out[i] = part
		else if (part === null || part === undefined) out[i] = part ?? null
		else if (part instanceof Error) out[i] = part.message || part.name
		else out[i] = toPortableLogValue(part, 4, seen)
	}
	return out
}

function deriveFastMsg(
	message: readonly unknown[] | undefined,
	caps: Required<RuntimeLogSinkCaps>,
): string {
	if (!message?.length) return ''
	let out = ''
	const n = Math.min(message.length, caps.maxMessageParts)
	for (let i = 0; i < n; i++) {
		if (out.length >= caps.maxMsgChars) break
		const part = message[i]
		if (typeof part === 'string') {
			const s =
				part.length > caps.maxMessagePartChars
					? `${part.slice(0, caps.maxMessagePartChars)}…`
					: part
			out += s
		} else if (typeof part === 'number' || typeof part === 'boolean' || typeof part === 'bigint')
			out += String(part)
		else if (part === null || part === undefined) out += String(part)
		else if (part instanceof Error) out += part.message || part.name
		else if (typeof part === 'function') {
			const name = (part as { name?: unknown }).name
			out += `[Function ${typeof name === 'string' && name ? name : 'anonymous'}]`
		} else if (typeof part === 'symbol') out += part.toString()
		else if (Array.isArray(part)) out += `[Array(${part.length})]`
		else if (typeof part === 'object') out += '[Object]'
		else out += String(part)
	}
	if (out.length <= caps.maxMsgChars) return out
	return `${out.slice(0, Math.max(0, caps.maxMsgChars - 1))}…`
}

function isErrorLike(v: unknown): v is { name?: unknown; message?: unknown; stack?: unknown } {
	return (
		!!v &&
		typeof v === 'object' &&
		('message' in (v as any) || 'stack' in (v as any) || 'name' in (v as any))
	)
}

function extractErrorLike(value: unknown, seen: WeakSet<object>): RuntimeLogError | undefined {
	if (value instanceof Error) return toPortableLogValue(value, 6, seen) as RuntimeLogError
	if (!isErrorLike(value)) return undefined
	return toPortableLogValue(value, 6, seen) as RuntimeLogError
}

export type RuntimeLogSinkConfig = {
	streamId?: string
	minLevel?: LogLevel

	/**
	 * Non-blocking batching. Aligns with LogTape sink guidance.
	 *
	 * Defaults: bufferSize=1000, flushIntervalMs=80.
	 */
	bufferSize?: number
	flushIntervalMs?: number

	/** In-memory retention window (lines). Default 200_000. */
	windowLines?: number

	/** Keep or compute caller in `props`. Default false. */
	caller?: boolean

	/** Never persist these top-level prop keys. */
	hiddenKeys?: string[]
	/** Persist these top-level prop keys as "[REDACTED]". */
	redactKeys?: string[]

	/** Keep a best-effort raw record snapshot in `raw`. Default false. */
	includeRaw?: boolean

	/** Safety caps for UI payload size (independent from LogTape sinks). */
	caps?: RuntimeLogSinkCaps
}

export type RuntimeLogSinkOptions = RuntimeLogSinkConfig & {
	/** @internal RuntimeLogging-owned store registry. */
	registry: RuntimeLogStoreRegistry
}

function pickExtraProps(
	raw: Record<string, unknown>,
	opts: {
		caller: boolean
		hiddenKeys: Set<string>
		redactKeys: Set<string>
		maxPropsKeys: number
	},
	seen: WeakSet<object>,
): Record<string, unknown> | undefined {
	let out: Record<string, unknown> | undefined

	if (opts.caller) {
		const existing = raw.caller
		if (typeof existing === 'string') {
			;(out ??= {}).caller = existing
		}
	}

	let kept = 0
	for (const k in raw) {
		if (!Object.hasOwn(raw, k)) continue
		if (raw[k] === undefined) continue
		if (isReservedLogProperty(k) && (k !== 'caller' || !opts.caller)) continue
		if (k === 'caller' && typeof raw[k] !== 'string' && !opts.caller) continue
		if (opts.hiddenKeys.has(k)) continue
		if (opts.redactKeys.has(k)) {
			;(out ??= {})[k] = '[REDACTED]'
			continue
		}
		if (kept++ >= opts.maxPropsKeys) break
		;(out ??= {})[k] = toPortableLogValue(raw[k], 4, seen)
	}
	return out
}

function readAttributedPluginNode(value: unknown): PluginNodeAddress | undefined {
	if (!value || typeof value !== 'object') return undefined
	try {
		return parsePluginNodeAddress(value)
	} catch {
		return undefined
	}
}

function toRuntimeLogLineInput(
	record: LogRecord,
	opts: {
		caller: boolean
		hiddenKeys: Set<string>
		redactKeys: Set<string>
		includeRaw: boolean
		caps: Required<RuntimeLogSinkCaps>
	},
): Omit<RuntimeLogLine, 'epoch' | 'seq' | 'streamId'> {
	const ts = record.timestamp
	const message = sanitizeMessageParts(record.message, new WeakSet<object>(), opts.caps)
	const msg = deriveFastMsg(record.message, opts.caps)

	const rawProps =
		record.properties && typeof record.properties === 'object'
			? (record.properties as Record<string, unknown>)
			: (Object.create(null) as Record<string, unknown>)

	const categoryPlugin = readPluginLogIdentity(record.category)?.node
	const plugin = categoryPlugin ?? readAttributedPluginNode(rawProps.plugin)
	const pluginReference = plugin ? formatPluginNodeReference(plugin) : undefined
	const pluginDisplayName = rawProps.pluginDisplayName
	const pluginLabel =
		plugin && typeof pluginDisplayName === 'string'
			? formatPluginNodeStandaloneLabel(plugin, pluginDisplayName)
			: pluginReference
	const context = typeof rawProps.context === 'string' ? (rawProps.context as string) : undefined
	const name =
		typeof rawProps.name === 'string'
			? (rawProps.name as string)
			: categoryPlugin && pluginLabel && context
				? formatLogName(context, pluginLabel)
				: context

	const props = pickExtraProps(
		rawProps,
		{
			caller: opts.caller,
			hiddenKeys: opts.hiddenKeys,
			redactKeys: opts.redactKeys,
			maxPropsKeys: opts.caps.maxPropsKeys,
		},
		new WeakSet<object>(),
	)

	const errorSeen = new WeakSet<object>()
	let error: RuntimeLogError | undefined
	if (rawProps.error !== undefined) error = extractErrorLike(rawProps.error, errorSeen)
	if (!error && rawProps.err !== undefined) error = extractErrorLike(rawProps.err, errorSeen)
	if (!error && rawProps.cause !== undefined) error = extractErrorLike(rawProps.cause, errorSeen)

	const raw = opts.includeRaw
		? toPortableLogValue(
				{
					timestamp: record.timestamp,
					level: record.level,
					category: [...record.category],
					message,
					properties: props,
				},
				6,
				new WeakSet<object>(),
			)
		: undefined

	return {
		ts,
		level: record.level,
		category: [...record.category],
		...(name === undefined ? {} : { name }),
		...(plugin === undefined ? {} : { plugin }),
		...(pluginReference === undefined ? {} : { pluginReference }),
		...(pluginLabel === undefined ? {} : { pluginLabel }),
		...(context === undefined ? {} : { context }),
		msg,
		...(message === undefined ? {} : { message }),
		...(props === undefined ? {} : { props }),
		...(error === undefined ? {} : { error }),
		...(raw === undefined ? {} : { raw }),
	}
}

/**
 * Create a LogTape sink that normalizes records into `RuntimeLogLine` and appends
 * to the in-memory runtime log store.
 */
export function createRuntimeLogSink(
	options: RuntimeLogSinkOptions,
): Sink & Disposable & { flush(): void } {
	const registry = options.registry
	const streamId = options.streamId ?? 'default'
	assertCustomLogStreamId(streamId)
	const minLevel = options.minLevel ?? 'trace'
	const bufferSize = Math.min(Math.max(1, Math.floor(options.bufferSize ?? 1000)), 50_000)
	const flushIntervalMs = Math.min(Math.max(0, Math.floor(options.flushIntervalMs ?? 80)), 60_000)
	const windowLines =
		typeof options.windowLines === 'number'
			? clampInt(options.windowLines, 200_000, 1, 2_000_000)
			: undefined

	const hiddenKeys = new Set((options.hiddenKeys ?? []).filter(Boolean))
	const redactKeys = new Set((options.redactKeys ?? []).filter(Boolean))
	const caller = options.caller ?? false
	const includeRaw = options.includeRaw ?? false

	const caps: Required<RuntimeLogSinkCaps> = {
		...DEFAULT_CAPS,
		...options.caps,
		maxMsgChars: clampInt(options.caps?.maxMsgChars, DEFAULT_CAPS.maxMsgChars, 100, 200_000),
		maxMessageParts: clampInt(options.caps?.maxMessageParts, DEFAULT_CAPS.maxMessageParts, 1, 200),
		maxMessagePartChars: clampInt(
			options.caps?.maxMessagePartChars,
			DEFAULT_CAPS.maxMessagePartChars,
			100,
			200_000,
		),
		maxPropsKeys: clampInt(options.caps?.maxPropsKeys, DEFAULT_CAPS.maxPropsKeys, 0, 10_000),
	}

	let buf: Array<Omit<RuntimeLogLine, 'epoch' | 'seq' | 'streamId'>> = []
	let timer: ReturnType<typeof setTimeout> | null = null
	let flushing = false

	const flush = () => {
		if (flushing) return
		if (timer) {
			clearTimeout(timer)
			timer = null
		}
		if (buf.length === 0) return
		flushing = true
		const batch = buf
		buf = []
		try {
			const store = registry.getOrCreate(streamId, { windowLines })
			store.append(batch)
		} catch {
			// Sink failures must never break app logging.
		} finally {
			flushing = false
		}
	}

	const schedule = () => {
		if (flushIntervalMs <= 0) return
		if (timer) return
		timer = setTimeout(flush, flushIntervalMs)
	}

	const sink: Sink & Disposable & { flush(): void } = (record) => {
		try {
			if (compareLogLevel(record.level, minLevel) < 0) return

			let input = record
			if (caller && typeof input.properties.caller !== 'string') {
				const captured = captureCaller()
				if (captured) input = { ...input, properties: { ...input.properties, caller: captured } }
			}

			buf.push(
				toRuntimeLogLineInput(input, {
					caller,
					hiddenKeys,
					redactKeys,
					includeRaw,
					caps,
				}),
			)
			if (buf.length >= bufferSize) {
				flush()
			} else {
				schedule()
			}
		} catch {
			// Ignore.
		}
	}
	sink.flush = flush
	sink[Symbol.dispose] = flush
	return sink
}
