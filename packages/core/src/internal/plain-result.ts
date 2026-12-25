export interface Ok<out T> {
	readonly ok: true
	readonly val: T
	readonly err?: never
}

export interface Err<out E> {
	readonly ok: false
	readonly err: E
	readonly val?: never
}

export type Result<T, E> = Ok<T> | Err<E>

export type Maybe<T> = T | null | undefined

export function createOk<T>(val: T): Ok<T> {
	return { ok: true, val }
}

export function createErr<E>(err: E): Err<E> {
	return { ok: false, err }
}

export function isOk<T, E>(input: Result<T, E>): input is Ok<T> {
	return input.ok
}
