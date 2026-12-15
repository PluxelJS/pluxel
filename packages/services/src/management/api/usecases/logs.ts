import {
	compileLogFilter,
	matchesLogFilterCompiled,
	OUTBOUND_HTTP_LOG_STREAM_ID,
	type LogFilter,
	type LogRangeResult,
	type LogStreamMeta,
	type RuntimeLogEvent,
	type RuntimeLogLine,
	type RuntimeLogStore,
} from '@pluxel/core/logging'
import { pluginNodeAddressEqual, type Context } from '@pluxel/core'
import { requireOutboundHttp } from '@pluxel/core/host'
import {
	getContextRuntimeLogging,
	requireContextRuntimeLogging,
} from '@pluxel/core/logging/internal'

export type LogsMetaInput = {
	streamId?: string
}

export type LogsMetaOutput = LogStreamMeta

export type LogsIndexOutput = Readonly<{ streams: readonly LogStreamMeta[] }>

export type LogsRangeInput = {
	streamId?: string
	epoch: number
	fromSeq?: string
	limit?: number
	filter?: LogFilter
}

export type LogsRangeOutput = LogRangeResult

export type LogsFollowInput = Readonly<{
	streamId?: string
	filter?: LogFilter
}>

export function logsIndex(ctx: Context): LogsIndexOutput {
	const stores = getContextRuntimeLogging(ctx)?.stores.list() ?? []
	const outbound = requireOutboundHttp(ctx.root).logs
	return Object.freeze({
		streams: Object.freeze(
			(outbound ? [...stores, outbound] : stores).map((store) => Object.freeze(store.meta())),
		),
	})
}

function toStreamId(input?: string): string {
	return input?.trim() ? input : 'default'
}

type ResolvedLogStream = {
	streamId: string
	store: RuntimeLogStore
	derivedFilter?: LogFilter
	virtual: boolean
}

function resolveStream(ctx: Context, input?: string): ResolvedLogStream {
	const requested = toStreamId(input)
	if (requested === OUTBOUND_HTTP_LOG_STREAM_ID) {
		const store = requireOutboundHttp(ctx.root).logs
		if (!store) throw new Error('Outbound HTTP request logs are disabled by the Host')
		return { streamId: requested, store, virtual: false }
	}
	const stores = requireContextRuntimeLogging(ctx).stores
	const defaultStore = stores.getOrCreate('default')
	if (requested === 'default') return { streamId: 'default', store: defaultStore, virtual: false }
	const existing = stores.get(requested)
	if (existing) return { streamId: requested, store: existing, virtual: false }
	if (requested.startsWith('context:')) {
		const context = requested.slice('context:'.length)
		if (!context) throw new Error('Invalid context stream id')
		return { streamId: requested, store: defaultStore, virtual: true, derivedFilter: { context } }
	}
	throw new Error(`Log stream not found: ${requested}`)
}

function assignDefined<T extends object>(out: T, k: keyof T, v: unknown) {
	if (v !== undefined && v !== null) (out as any)[k] = v
}

function mergeFilters(a: LogFilter | undefined, b: LogFilter | undefined): LogFilter | null {
	if (!a) return b ?? {}
	if (!b) return a
	if (a.plugin && b.plugin && !pluginNodeAddressEqual(a.plugin, b.plugin)) return null
	if (a.context && b.context && a.context !== b.context) return null
	if (a.displayName && b.displayName && a.displayName !== b.displayName) return null
	if (a.category && b.category && a.category !== b.category) return null
	const out: LogFilter = { ...a }
	assignDefined(out, 'plugin', b.plugin)
	assignDefined(out, 'context', b.context)
	assignDefined(out, 'displayName', b.displayName)
	assignDefined(out, 'category', b.category)
	return out
}

function mapLinesStreamId(lines: RuntimeLogLine[], streamId: string): RuntimeLogLine[] {
	return lines.map((l) => ({ ...l, streamId }))
}

export function logsMeta(ctx: Context, input: LogsMetaInput = {}): LogsMetaOutput {
	const resolved = resolveStream(ctx, input.streamId)
	return { ...resolved.store.meta(), streamId: resolved.streamId }
}

export function logsRange(ctx: Context, input: LogsRangeInput): LogsRangeOutput {
	const resolved = resolveStream(ctx, input.streamId)
	const filter = mergeFilters(input.filter, resolved.derivedFilter)
	if (filter === null)
		return {
			ok: false,
			code: 'invalid',
			message: 'Conflicting filters',
			streamId: resolved.streamId,
		}
	const out = resolved.store.range({
		epoch: input.epoch,
		fromSeq: input.fromSeq,
		limit: input.limit ?? 2000,
		filter,
	})
	if (!out.ok) return resolved.virtual ? { ...out, streamId: resolved.streamId } : out
	if (!resolved.virtual) return out
	return {
		...out,
		streamId: resolved.streamId,
		lines: mapLinesStreamId(out.lines, resolved.streamId),
	}
}

/** Subscribe to one resolved store. Queueing and backpressure remain transport-owned. */
export function logsFollow(
	ctx: Context,
	input: LogsFollowInput,
	listener: (event: RuntimeLogEvent) => void,
): () => void {
	const resolved = resolveStream(ctx, input.streamId)
	const filter = mergeFilters(input.filter, resolved.derivedFilter)
	if (filter === null) throw new TypeError('Conflicting log filters')
	const compiled = compileLogFilter(filter)
	return resolved.store.subscribe((event) => {
		if (event.type === 'reset') {
			listener(
				resolved.virtual
					? Object.freeze({ ...event, streamId: resolved.streamId })
					: Object.freeze({ ...event }),
			)
			return
		}
		const lines = compiled.hasFilter
			? event.lines.filter((line) => matchesLogFilterCompiled(line, compiled))
			: event.lines
		if (lines.length === 0) return
		listener(
			Object.freeze({
				...event,
				streamId: resolved.streamId,
				lines: Object.freeze(
					resolved.virtual ? mapLinesStreamId(lines, resolved.streamId) : [...lines],
				),
			}),
		)
	})
}
