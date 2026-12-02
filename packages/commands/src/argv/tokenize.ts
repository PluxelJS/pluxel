import { CommandError, type ArgumentSyntaxReason } from '../types'
import type { ArgvInput, ArgvToken } from './types'

export class ArgvCursor {
	position = 0
	readonly source: string
	readonly #tokens?: readonly ArgvToken[]

	constructor(input: ArgvInput) {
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

	peek(): ArgvToken | undefined {
		if (this.#tokens) return this.#tokens[this.position]
		const start = this.#textStart()
		if (start === this.source.length) return undefined
		return tokenize(this.source, start)
	}

	next(): ArgvToken | undefined {
		const token = this.peek()
		if (token) this.position = this.#tokens ? this.position + 1 : token.end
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
		while (start < this.source.length && /\s/.test(this.source[start]!)) start++
		return start
	}
}

function tokenize(input: string, start: number): ArgvToken {
	let index = start
	let value = ''
	let quote: "'" | '"' | undefined
	while (index < input.length) {
		const current = input[index]!
		if (!quote && /\s/.test(current)) break
		if (!quote && (current === "'" || current === '"')) {
			quote = current
			index++
			continue
		}
		if (quote === current) {
			quote = undefined
			index++
			continue
		}
		if (current === '\\' && quote !== "'") {
			index++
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
		value += input[index++]!
	}
	if (quote)
		throw syntaxError('Unterminated quoted string', 'unterminated_quote', input, start, index)
	return { value, raw: input.slice(start, index), start, end: index }
}

function syntaxError(
	message: string,
	reason: ArgumentSyntaxReason,
	input: string,
	start: number,
	end: number,
): CommandError<'ARGUMENT_SYNTAX'> {
	return new CommandError('ARGUMENT_SYNTAX', 'Invalid command input', {
		message,
		details: { reason, at: { start, end, raw: input.slice(start, end) } },
	})
}
