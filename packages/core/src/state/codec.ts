import type { StandardSchemaV1 } from '@standard-schema/spec'
import { pluginNodeAddressEqual, parsePluginNodeAddress } from '../plugins/runtime/identity'
import { exceedsUtf8Budget } from '../storage/documents'
import { StateError } from './error'
import type { StateIdentity } from './types'

type PreparedState = { value: unknown; text: string }
type ValidationCode = 'INVALID_VALUE' | 'SNAPSHOT_INVALID'

export class StateCodec {
	private readonly frozen = new WeakSet<object>()

	constructor(
		private readonly identity: StateIdentity,
		private readonly maxBytes: number,
		readonly schema?: StandardSchemaV1,
	) {}

	prepare(input: unknown, code: ValidationCode = 'INVALID_VALUE'): PreparedState {
		// Give schemas an isolated snapshot and enforce the JSON boundary on both sides.
		const candidate = this.prepareValue(input, code)
		const value = this.schema
			? this.prepareValue(this.validate(this.schema, candidate, code), code)
			: candidate
		let text: string
		try {
			text =
				JSON.stringify({
					format: 'pluxel.state',
					formatVersion: 1,
					identity: this.identity,
					state: value,
				}) + '\n'
		} catch (cause) {
			throw this.invalid(code, 'State must be well-formed plain JSON.', cause)
		}
		this.assertBudget(text)
		return { value, text }
	}

	private prepareValue(input: unknown, code: ValidationCode): unknown {
		try {
			return this.clone(input, new WeakSet())
		} catch (cause) {
			throw this.invalid(code, 'State must be well-formed plain JSON.', cause)
		}
	}

	decode(text: string): PreparedState {
		this.assertBudget(text)
		let value: unknown
		try {
			const parsed = JSON.parse(text)
			if (
				!parsed ||
				typeof parsed !== 'object' ||
				Object.keys(parsed).length !== 4 ||
				parsed.format !== 'pluxel.state' ||
				parsed.formatVersion !== 1 ||
				!Object.hasOwn(parsed, 'state') ||
				!parsed.identity ||
				Object.keys(parsed.identity).length !== 2 ||
				parsed.identity.kind !== this.identity.kind ||
				!pluginNodeAddressEqual(parsePluginNodeAddress(parsed.identity.node), this.identity.node)
			)
				throw new TypeError('Unknown snapshot format or identity.')
			value = parsed.state
		} catch (cause) {
			throw this.invalid('SNAPSHOT_INVALID', 'Cannot decode this Plugin node snapshot.', cause)
		}
		return this.prepare(value, 'SNAPSHOT_INVALID')
	}

	private validate(schema: StandardSchemaV1, input: unknown, code: ValidationCode): unknown {
		let result: ReturnType<StandardSchemaV1['~standard']['validate']>
		try {
			result = schema['~standard'].validate(input)
		} catch (cause) {
			throw this.invalid(code, 'State schema validation threw.', cause)
		}
		if (!result || typeof result !== 'object')
			throw this.invalid(code, 'State schema returned an invalid validation result.')
		if ('then' in result && typeof result.then === 'function') {
			void Promise.resolve(result).catch(() => {})
			throw new TypeError('[core.state] State schema validation must be synchronous.')
		}
		if ('issues' in result && result.issues)
			throw this.invalid(code, 'State does not match the schema.', result.issues)
		if ('value' in result) return result.value
		throw this.invalid(code, 'State schema returned an invalid validation result.')
	}

	private clone(value: unknown, ancestors: WeakSet<object>): unknown {
		if (
			value === null ||
			typeof value === 'boolean' ||
			(typeof value === 'number' && Number.isFinite(value)) ||
			(typeof value === 'string' && value.isWellFormed())
		)
			return value
		if (typeof value !== 'object' || value === null) throw new TypeError('Expected a JSON value.')
		if (this.frozen.has(value)) return value
		if (ancestors.has(value)) throw new TypeError('State contains a cycle.')
		ancestors.add(value)

		const prototype = Object.getPrototypeOf(value)
		const keys = Reflect.ownKeys(value)
		let clone: object
		if (Array.isArray(value)) {
			if (prototype !== Array.prototype || keys.length !== value.length + 1)
				throw new TypeError('Expected a dense JSON array.')
			clone = Array.from({ length: value.length }, (_, index) =>
				this.clone(dataField(value, String(index)), ancestors),
			)
		} else {
			if (prototype !== Object.prototype && prototype !== null)
				throw new TypeError('Expected a plain JSON object.')
			clone = Object.fromEntries(
				keys.map((key) => {
					if (typeof key !== 'string' || !key.isWellFormed())
						throw new TypeError('Expected a well-formed string key.')
					return [key, this.clone(dataField(value, key), ancestors)]
				}),
			)
			if (prototype === null) Object.setPrototypeOf(clone, null)
		}
		ancestors.delete(value)
		Object.freeze(clone)
		this.frozen.add(clone)
		return clone
	}

	private assertBudget(text: string): void {
		if (exceedsUtf8Budget(text, this.maxBytes))
			throw new StateError(
				'BUDGET_EXCEEDED',
				`Snapshot exceeds ${this.maxBytes} UTF-8 bytes.`,
				this.identity,
			)
	}

	private invalid(code: ValidationCode, message: string, cause?: unknown): StateError {
		return new StateError(code, message, this.identity, cause === undefined ? undefined : { cause })
	}
}

function dataField(object: object, key: string): unknown {
	const descriptor = Object.getOwnPropertyDescriptor(object, key)
	if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value'))
		throw new TypeError('Expected an enumerable JSON data field.')
	return descriptor.value
}

/** Compare prepared JSON values independently of object key order. */
export function sameState(left: unknown, right: unknown): boolean {
	if (left === right) return true
	if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false
	if (Array.isArray(left) !== Array.isArray(right)) return false
	const keys = Object.keys(left)
	return (
		keys.length === Object.keys(right).length &&
		keys.every(
			(key) =>
				Object.hasOwn(right, key) && sameState(Reflect.get(left, key), Reflect.get(right, key)),
		)
	)
}
