export type ScopeValue = string | number | bigint
export type ScopeType = StringConstructor | NumberConstructor | BigIntConstructor
export type ScopeValueFor<Type extends ScopeType> = Type extends StringConstructor
	? string
	: Type extends NumberConstructor
		? number
		: bigint

export type ScopeCodecName = 'stringId' | 'integerId' | 'bigintId'

export interface ScopeCodec {
	readonly name: ScopeCodecName
	normalize(value: unknown): ScopeValue
	encodeText(value: ScopeValue): string
	decodeText(text: string): ScopeValue
}

const nativeIsWellFormed = String.prototype.isWellFormed

export function isWellFormedText(value: unknown): value is string {
	return (
		typeof value === 'string' &&
		value.length > 0 &&
		(nativeIsWellFormed ? nativeIsWellFormed.call(value) : !/[\ud800-\udfff]/u.test(value))
	)
}

export function requireText(value: unknown, label: string): string {
	if (!isWellFormedText(value) || value.includes('\0')) {
		throw new TypeError(`${label} must be a non-empty, well-formed string without NUL`)
	}
	return value
}

export function requireRecord(input: unknown, label: string): asserts input is object {
	if (!input || typeof input !== 'object') throw new TypeError(`${label} must be an object`)
	const prototype = Object.getPrototypeOf(input)
	if (prototype !== Object.prototype && prototype !== null) {
		throw new TypeError(`${label} must be a plain object`)
	}
}

export function requireFields(input: unknown, fields: readonly string[], label: string): void {
	requireRecord(input, label)
	const keys = Reflect.ownKeys(input)
	for (let index = 0; index < keys.length; index++) {
		const key = keys[index]!
		if (typeof key !== 'string' || !fields.includes(key)) {
			throw new TypeError(`Unexpected ${label} field: ${String(key)}`)
		}
	}
}

function scopeText(value: unknown): string {
	return requireText(value, 'Scope value')
}

function integer(value: unknown): number {
	if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
		throw new TypeError('Scope value must be a safe integer')
	}
	return value === 0 ? 0 : value
}

function bigInteger(value: unknown): bigint {
	if (typeof value !== 'bigint') throw new TypeError('Scope value must be a bigint')
	return value
}

function decimal(value: unknown): string {
	if (typeof value !== 'string' || !/^-?(0|[1-9][0-9]*)$/.test(value)) {
		throw new TypeError('Scope value must use canonical decimal text')
	}
	return value
}

const stringCodec = /* @__PURE__ */ Object.freeze<ScopeCodec>({
	name: 'stringId',
	normalize: scopeText,
	encodeText: scopeText,
	decodeText: scopeText,
})

const numberCodec = /* @__PURE__ */ Object.freeze<ScopeCodec>({
	name: 'integerId',
	normalize: integer,
	encodeText(value) {
		return String(integer(value))
	},
	decodeText(text) {
		const value = integer(Number(decimal(text)))
		if (String(value) !== text) throw new TypeError('Scope value must use canonical decimal text')
		return value
	},
})

const bigintCodec = /* @__PURE__ */ Object.freeze<ScopeCodec>({
	name: 'bigintId',
	normalize: bigInteger,
	encodeText(value) {
		return String(bigInteger(value))
	},
	decodeText(text) {
		const value = BigInt(decimal(text))
		if (String(value) !== text) throw new TypeError('Scope value must use canonical decimal text')
		return value
	},
})

export function scopeCodec(type: ScopeType): ScopeCodec {
	if (type === String) return stringCodec
	if (type === Number) return numberCodec
	if (type === BigInt) return bigintCodec
	throw new TypeError('Permission scope or subject type must be String, Number, or BigInt')
}
