import {
	defaultConsoleFormatter,
	getConsoleSink,
	withFilter,
	type Config,
	type LogRecord,
} from '@logtape/logtape'
import { isReservedLogProperty } from './host'
import type { RuntimeLoggingSetup } from './logging'

function formatDefaultConsoleRecord(record: LogRecord): readonly unknown[] {
	const base = defaultConsoleFormatter(record)
	if (record.level !== 'warning' && record.level !== 'error' && record.level !== 'fatal') {
		return base
	}
	const details: Record<string, unknown> = {}
	let count = 0
	for (const [key, value] of Object.entries(record.properties)) {
		if (value === undefined || isReservedLogProperty(key)) continue
		details[key] = value
		count++
	}
	if (count === 0) return base
	if (count === 1 && Object.hasOwn(details, 'error')) return [...base, details.error]
	return [...base, details]
}

/** The optional application preset; custom configurations replace it completely. */
export function defaultLoggingConfig({
	createRuntimeLogSink,
}: RuntimeLoggingSetup): Config<string, string> {
	return {
		sinks: {
			console: withFilter(getConsoleSink({ formatter: formatDefaultConsoleRecord }), 'info'),
			store: createRuntimeLogSink({ caller: true }),
		},
		loggers: [
			{ category: ['pluxel'], sinks: ['console', 'store'], lowestLevel: 'trace' },
			{
				category: ['pluxel', 'debug'],
				sinks: ['store'],
				parentSinks: 'override',
				lowestLevel: 'trace',
			},
			{ category: ['logtape', 'meta'], sinks: ['console'], lowestLevel: 'warning' },
		],
	}
}
