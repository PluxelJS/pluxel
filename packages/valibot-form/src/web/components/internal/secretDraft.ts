import { createContext, type Context } from 'react'
import type { SecretFieldNode } from '../../../core/fields'
import { resolveAutoFormTexts, type AutoFormTexts } from './formTexts'

export type SecretFieldSource = Readonly<{
	path: readonly string[]
	source: 'env' | 'file' | 'sealed' | 'code' | 'saved'
	name?: string
	readonly: boolean
}>
export type SecretFieldOptions = Readonly<{
	secrets: readonly SecretFieldSource[]
	shadowedPaths?: readonly (readonly string[])[]
	writable: boolean
	effectiveInput?: Readonly<Record<string, unknown>>
}>
export const SecretFields: Context<SecretFieldOptions | undefined> = createContext<
	SecretFieldOptions | undefined
>(undefined)

const DRAFT: unique symbol = Symbol('secret field draft')
type Draft =
	| Readonly<{ [DRAFT]: 'remove' }>
	| Readonly<{ [DRAFT]: 'set'; text: string; value: unknown }>
	| Readonly<{ [DRAFT]: 'invalid'; text: string; message: string }>
export const removeSecretDraft: Draft = Object.freeze({ [DRAFT]: 'remove' })
export function readSecretDraft(value: unknown): Draft | undefined {
	return value && typeof value === 'object' && Object.hasOwn(value, DRAFT)
		? (value as Draft)
		: undefined
}

export function secretDraftAction(value: Draft): Draft[typeof DRAFT] {
	return value[DRAFT]
}

export type SecretDraftMessages = Pick<
	AutoFormTexts['secret'],
	'minLengthError' | 'invalidJsonError' | 'invalidBase64Error'
>

const defaultSecretDraftMessages: SecretDraftMessages = resolveAutoFormTexts().secret

export function editSecretDraft(
	text: string,
	node: SecretFieldNode,
	messages: SecretDraftMessages = defaultSecretDraftMessages,
): Draft | undefined {
	if (!text) return undefined
	const invalid = (message: string): Draft => ({ [DRAFT]: 'invalid', text, message })
	if (node.minLength !== undefined && text.length < node.minLength)
		return invalid(messages.minLengthError(node.minLength))
	let value: unknown = text
	try {
		if (node.valueKind === 'json') value = JSON.parse(text)
		if (node.valueKind === 'binary')
			value = Uint8Array.from(atob(text), (character) => character.charCodeAt(0))
	} catch {
		return invalid(
			node.valueKind === 'json' ? messages.invalidJsonError : messages.invalidBase64Error,
		)
	}
	return { [DRAFT]: 'set', text, value }
}

export function hasInvalidSecretDraft(input: unknown): boolean {
	const draft = readSecretDraft(input)
	if (draft) return 'message' in draft
	return !!(input && typeof input === 'object' && Object.values(input).some(hasInvalidSecretDraft))
}
