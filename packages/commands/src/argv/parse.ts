import { CommandError } from '../types'
import { closestSuggestions, suggestionSuffix, type SuggestionCandidate } from './suggest'
import type { CompiledLayout, CompiledParameter } from './compile'
import type { ArgvTailConfig, ArgvToken } from './types'
import type { ArgvCursor } from './tokenize'

export function parseCandidate(entry: CompiledLayout, cursor: ArgvCursor): Record<string, unknown> {
	const candidate: Record<string, unknown> = {}
	let positionalIndex = 0
	let optionsEnabled = true

	const assign = (parameter: CompiledParameter, value: unknown) => {
		if (parameter.type === 'array') {
			const values = Object.hasOwn(candidate, parameter.key)
				? (candidate[parameter.key] as unknown[])
				: defineCandidateValue(candidate, parameter.key, [])
			if (Array.isArray(value)) values.push(...value)
			else values.push(value)
			return
		}
		if (Object.hasOwn(candidate, parameter.key)) {
			throw syntaxError(`Parameter "${parameter.name}" was provided more than once`, {
				reason: 'duplicate_parameter',
				parameter: parameter.name,
			})
		}
		defineCandidateValue(candidate, parameter.key, value)
	}

	const optionValue = (parameter: CompiledParameter, body: string, separator: number) => {
		if (separator >= 0) return coerce(parameter, body.slice(separator + 1))
		if (parameter.type === 'boolean') return true
		const next = cursor.peek()
		if (!next || (looksLikeOption(entry, next.raw) && looksLikeOption(entry, next.value))) {
			throw syntaxError(`Missing value for "${parameter.name}"`, {
				reason: 'missing_value',
				parameter: parameter.name,
			})
		}
		cursor.next()
		return coerce(parameter, next.value)
	}

	while (true) {
		const positional = entry.positionals[positionalIndex]
		if (entry.tail && !positional) {
			const rest = cursor.rest
			if (rest === undefined) break
			const first = rest.match(/^\S*/)?.[0] ?? ''
			if (!optionsEnabled || !looksLikeOption(entry, first)) {
				applyTail(entry.tail, candidate, rest)
				break
			}
		}
		const token = cursor.next()
		if (!token) break
		const option =
			optionsEnabled && looksLikeOption(entry, token.raw) && looksLikeOption(entry, token.value)
		if (option && token.value === '--') {
			optionsEnabled = false
			continue
		}
		if (option && token.value.startsWith('--')) {
			const body = token.value.slice(2)
			const separator = body.indexOf('=')
			const name = normalizeParameterName(separator >= 0 ? body.slice(0, separator) : body)
			const parameter = entry.optionAliases.get(name)
			if (parameter) {
				assign(parameter, optionValue(parameter, body, separator))
				continue
			}
			if (separator < 0 && name.startsWith('no-')) {
				const flag = entry.optionAliases.get(name.slice(3))
				if (flag?.type === 'boolean') {
					assign(flag, false)
					continue
				}
			}
			throw unknownParameter(entry, token, name)
		}
		if (option) {
			const body = token.value.slice(1)
			const separator = body.indexOf('=')
			if (separator < 0 && body.length > 1) {
				const grouped = [...body].map((name) =>
					entry.optionAliases.get(normalizeParameterName(name)),
				)
				if (grouped.every((parameter) => parameter?.type === 'boolean')) {
					for (const parameter of grouped) assign(parameter!, true)
					continue
				}
			}
			const name = separator >= 0 ? body.slice(0, separator) : body
			const parameter = name.length === 1 && entry.optionAliases.get(normalizeParameterName(name))
			if (!parameter) throw unknownParameter(entry, token, name)
			assign(parameter, optionValue(parameter, body, separator))
			continue
		}
		if (positional) {
			assign(positional, coerce(positional, token.value))
			positionalIndex++
			continue
		}
		throw syntaxError(`Unexpected positional argument "${token.value}"`, {
			reason: 'unexpected_positional',
			at: { start: token.start, end: token.end, raw: token.raw },
		})
	}

	return candidate
}

function applyTail(
	tail: ArgvTailConfig<any>,
	candidate: Record<string, unknown>,
	raw: string,
): void {
	if (tail.mode === 'text') {
		defineCandidateValue(candidate, String(tail.key), raw)
		return
	}
	defineCandidateValue(candidate, String(tail.key), parseJson(raw, String(tail.key)))
}

function defineCandidateValue<T>(candidate: Record<string, unknown>, key: string, value: T): T {
	Object.defineProperty(candidate, key, {
		value,
		enumerable: true,
		configurable: true,
		writable: true,
	})
	return value
}

const booleanValues = new Map<string, boolean>([
	['true', true],
	['1', true],
	['yes', true],
	['on', true],
	['false', false],
	['0', false],
	['no', false],
	['off', false],
])

function coerce(parameter: CompiledParameter, raw: string): unknown {
	const type = parameter.type === 'array' ? parameter.itemType! : parameter.type
	switch (type) {
		case 'string':
			if (parameter.choices && !parameter.choices.includes(raw)) {
				throw invalidChoice(parameter, raw)
			}
			return raw
		case 'number': {
			const value = Number(raw)
			if (!raw.trim() || !Number.isFinite(value)) throw invalidValue(parameter, 'number')
			return value
		}
		case 'integer': {
			const value = Number(raw)
			if (!raw.trim() || !Number.isInteger(value)) throw invalidValue(parameter, 'integer')
			return value
		}
		case 'boolean': {
			const value = booleanValues.get(raw.toLowerCase())
			if (value === undefined) throw invalidValue(parameter, 'boolean')
			return value
		}
		case 'json':
			return parseJson(raw, parameter.name)
	}
}

function parseJson(raw: string, parameter: string): unknown {
	try {
		return JSON.parse(raw)
	} catch (error) {
		throw new CommandError('ARGUMENT_SYNTAX', 'Invalid command input', {
			message: `Invalid JSON for "${parameter}"`,
			details: { reason: 'invalid_json', parameter },
			cause: error,
		})
	}
}

function normalizeParameterName(value: string): string {
	return value.replaceAll('_', '-').toLowerCase()
}

function looksLikeOption(entry: CompiledLayout, value: string): boolean {
	if (value.length < 2 || !value.startsWith('-')) return false
	if (/^-(?:\d+(?:\.\d+)?|\.\d+)$/.test(value)) {
		return value.length === 2 && entry.optionAliases.has(value[1]!)
	}
	return true
}

function unknownParameter(
	entry: CompiledLayout,
	token: ArgvToken,
	name: string,
): CommandError<'ARGUMENT_SYNTAX'> {
	const candidates: SuggestionCandidate[] = []
	for (const parameter of new Set(entry.optionAliases.values())) {
		for (const optionName of parameter.optionNames) {
			candidates.push({
				compare: name,
				display: optionName.length === 1 ? `-${optionName}` : `--${optionName}`,
			})
		}
	}
	const suggestions = closestSuggestions(candidates, {
		normalize: normalizeParameterName,
		displayToComparable: (display) => display.replace(/^--?/, ''),
	})
	return syntaxError(`Unknown option "${token.raw}"${suggestionSuffix(suggestions)}`, {
		reason: 'unknown_parameter',
		parameter: name,
		at: { start: token.start, end: token.end, raw: token.raw },
		...(suggestions.length > 0 ? { suggestions } : {}),
	})
}

function invalidChoice(
	parameter: CompiledParameter,
	actual: string,
): CommandError<'ARGUMENT_SYNTAX'> {
	const allowedValues = parameter.choices!
	const suggestions = closestSuggestions(
		allowedValues.map((value) => ({ compare: actual, display: value })),
		{ normalize: (value) => value.toLowerCase() },
	)
	const preview = allowedValues.slice(0, 5).map((value) => JSON.stringify(value))
	const expected = `${preview.join(', ')}${allowedValues.length > preview.length ? ', …' : ''}`
	return syntaxError(`Expected one of ${expected} for "${parameter.name}"`, {
		reason: 'invalid_choice',
		parameter: parameter.name,
		allowedValues,
		...(suggestions.length > 0 ? { suggestions } : {}),
	})
}

function invalidValue(
	parameter: CompiledParameter,
	expected: 'number' | 'integer' | 'boolean',
): CommandError<'ARGUMENT_SYNTAX'> {
	return syntaxError(`Expected ${expected} for "${parameter.name}"`, {
		reason: `invalid_${expected}`,
		parameter: parameter.name,
	})
}

export function syntaxError(
	message: string,
	details: NonNullable<import('../types').CommandErrorDetails<'ARGUMENT_SYNTAX'>>,
	cause?: unknown,
): CommandError<'ARGUMENT_SYNTAX'> {
	return new CommandError('ARGUMENT_SYNTAX', 'Invalid command input', {
		message,
		details,
		...(cause !== undefined ? { cause } : {}),
	})
}
