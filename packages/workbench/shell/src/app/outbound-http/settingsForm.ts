import type { OutboundHttpSettings } from '@pluxel/services/management/protocol'

export type OutboundHttpFormValues = Readonly<{
	origins: Readonly<{ mode: 'inherit' | 'deny' | 'list'; text: string }>
	timeoutMs: number | string
	headers: string
}>

export function outboundHttpFormValues(settings: OutboundHttpSettings): OutboundHttpFormValues {
	const { allowedOrigins, timeoutMs, headers } = settings
	return {
		origins: {
			mode: allowedOrigins === undefined ? 'inherit' : allowedOrigins.length > 0 ? 'list' : 'deny',
			text: allowedOrigins?.join('\n') ?? '',
		},
		timeoutMs: timeoutMs ?? '',
		headers: Object.entries(headers ?? {})
			.map(([name, value]) => `${name}: ${value}`)
			.join('\n'),
	}
}

export function readOutboundHttpForm(form: OutboundHttpFormValues): OutboundHttpSettings | null {
	const { origins, timeoutMs, headers } = form
	const allowedOrigins =
		origins.mode === 'inherit'
			? undefined
			: origins.mode === 'deny'
				? []
				: origins.text
						.split('\n')
						.map((origin) => origin.trim())
						.filter(Boolean)
	if (origins.mode === 'list' && !allowedOrigins?.length) {
		throw new TypeError('请填写允许的目标，或将目标策略设为禁止。')
	}
	if (
		timeoutMs !== '' &&
		(typeof timeoutMs !== 'number' || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1)
	) {
		throw new RangeError('超时必须是正整数。')
	}

	const headerValues = new Map<string, string>()
	for (const line of headers.split('\n')) {
		if (!line.trim()) continue
		const separator = line.indexOf(':')
		const name = separator > 0 ? line.slice(0, separator).trim().toLowerCase() : ''
		if (!name) throw new TypeError('每个请求头必须包含名称和值，用冒号分隔。')
		if (headerValues.has(name)) throw new TypeError(`请求头“${name}”重复。`)
		headerValues.set(name, line.slice(separator + 1).replace(/^ /, ''))
	}

	const settings: OutboundHttpSettings = {
		...(allowedOrigins === undefined ? {} : { allowedOrigins }),
		...(timeoutMs === '' ? {} : { timeoutMs }),
		...(headerValues.size > 0 ? { headers: Object.fromEntries(headerValues) } : {}),
	}
	return Object.keys(settings).length > 0 ? settings : null
}
