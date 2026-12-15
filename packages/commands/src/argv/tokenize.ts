import { ArgumentSyntaxError, type ArgumentSyntaxReason } from '../failures'
import type { ArgvInput, ArgvLiteralSpan, ArgvToken } from './types'

export class ArgvCursor {
	position = 0
	readonly source: string
	readonly #tokens?: readonly ArgvToken[]

	readonly #literals?: ReadonlyMap<number, number>

	constructor(input: ArgvInput, literals?: readonly ArgvLiteralSpan[]) {
		if (literals?.length) {
			const spans = new Map<number, number>()
			let previousEnd = 0
			for (const { start, end } of literals) {
				if (
					typeof input !== 'string' ||
					!Number.isSafeInteger(start) ||
					!Number.isSafeInteger(end) ||
					start < previousEnd ||
					start >= end ||
					end > input.length
				) {
					throw new ArgumentSyntaxError({
						message: 'Invalid literal span',
						details: { reason: 'invalid_literal_span' },
					})
				}
				spans.set(start, end)
				previousEnd = end
			}
			this.#literals = spans
		}
		if (typeof input === 'string') {
			this.source = input
			return
		}
		this.source = input.join(' ')
		let start = 0
		this.#tokens = input.map((value) => {
			const end = start + value.length
			const token = { value, raw: value, start, end }
			start = end + 1
			return token
		})
	}

	next(): ArgvToken | undefined {
		if (this.#tokens) {
			const token = this.#tokens[this.position]
			if (token) this.position++
			return token
		}
		const start = this.#textStart()
		if (start === this.source.length) return undefined
		const token = tokenize(this.source, start, this.#literals)
		this.position = token.end
		return token
	}

	get rest(): string | undefined {
		if (this.#tokens) {
			const token = this.#tokens[this.position]
			return token && this.source.slice(token.start)
		}
		const start = this.#textStart()
		return start < this.source.length ? this.source.slice(start) : undefined
	}

	#textStart(): number {
		let start = this.position
		while (
			start < this.source.length &&
			/\s/.test(this.source[start]!) &&
			!this.#literals?.has(start)
		)
			start++
		return start
	}
}

function tokenize(input: string, start: number, literals?: ReadonlyMap<number, number>): ArgvToken {
	let index = start
	let segment = start
	let cooked = ''
	let quote: "'" | '"' | undefined
	while (index < input.length) {
		const end = literals?.get(index)
		if (end !== undefined) {
			index = end
			continue
		}
		const current = input[index]!
		if (!quote && /\s/.test(current)) break
		if (quote === current || (!quote && (current === "'" || current === '"'))) {
			cooked += input.slice(segment, index)
			quote = quote ? undefined : current
			segment = ++index
			continue
		}
		if (current === '\\' && quote !== "'") {
			cooked += input.slice(segment, index)
			segment = ++index
			if (literals?.has(index)) continue
			if (index >= input.length) {
				throw syntaxError(
					'Dangling escape in command input',
					'dangling_escape',
					input,
					start,
					index,
				)
			}
		}
		index++
	}
	if (quote)
		throw syntaxError('Unterminated quoted string', 'unterminated_quote', input, start, index)
	const raw = input.slice(start, index)
	return {
		value: segment === start ? raw : cooked + input.slice(segment, index),
		raw,
		start,
		end: index,
	}
}

function syntaxError(
	message: string,
	reason: ArgumentSyntaxReason,
	input: string,
	start: number,
	end: number,
): ArgumentSyntaxError {
	return new ArgumentSyntaxError({
		message,
		details: { reason, at: { start, end, raw: input.slice(start, end) } },
	})
}
