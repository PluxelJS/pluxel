import type { Perm, PermissionEngine } from './token.ts'
export interface ScopeCodec {
	readonly name: PermissionEngine.ScopeCodecName
	normalize(value: unknown): Perm.ScopeValue
	encodeText(value: Perm.ScopeValue): string
	decodeText(text: string): Perm.ScopeValue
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

const canonicalDecimal = /^(?:0|-?[1-9][0-9]*)$/

function decimal(value: unknown): string {
	if (typeof value !== 'string' || !canonicalDecimal.test(value)) {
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
		return integer(Number(decimal(text)))
	},
})

const bigintCodec = /* @__PURE__ */ Object.freeze<ScopeCodec>({
	name: 'bigintId',
	normalize: bigInteger,
	encodeText(value) {
		return String(bigInteger(value))
	},
	decodeText(text) {
		return BigInt(decimal(text))
	},
})

export function scopeCodec(type: Perm.ScopeType): ScopeCodec {
	if (type === String) return stringCodec
	if (type === Number) return numberCodec
	if (type === BigInt) return bigintCodec
	throw new TypeError('Permission scope or subject type must be String, Number, or BigInt')
}
