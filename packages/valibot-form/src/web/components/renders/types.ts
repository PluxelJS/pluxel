import type { ComponentType, KeyboardEventHandler } from 'react'
import type { FieldNode } from '../../../core/fields'
import type { FormFieldPath } from '../internal/fieldPath'

export type FormFieldError =
	| string
	| {
			message: string
	  }

export interface FormInputProps {
	name: string
	id?: string
	errorId?: string
	descriptionId?: string
	'aria-invalid'?: boolean
	'aria-describedby'?: string | undefined
	onBlur?: () => void
	onKeyDown?: KeyboardEventHandler<HTMLElement>
	onChange?: (value: unknown) => void
	disabled?: boolean
	readOnly?: boolean
}

export interface RendererProps<TNode extends FieldNode = FieldNode> {
	node: TNode
	path: FormFieldPath
	/** Arrays and unions that can replace their value with an array. */
	arrayActions?: {
		push: (value: unknown) => void
		remove: (index: number) => void
		move: (from: number, to: number) => void
	}
	value?: unknown
	errors?: readonly FormFieldError[]
	inputProps: FormInputProps
}

type ScalarKind = 'string' | 'number' | 'boolean' | 'picklist'

export type ScalarRendererProps<K extends ScalarKind> = Omit<
	RendererProps<Extract<FieldNode, { kind: K }>>,
	'arrayActions'
>

export type ScalarRenderers = {
	readonly [K in ScalarKind]?: ComponentType<ScalarRendererProps<K>>
}

export interface TriggerOptions {
	blur?: boolean
}

export function toInputString(value: unknown): string {
	if (value == null) return ''
	if (
		typeof value === 'string' ||
		typeof value === 'number' ||
		typeof value === 'bigint' ||
		typeof value === 'boolean'
	) {
		return String(value)
	}
	try {
		return JSON.stringify(value) ?? ''
	} catch {
		return ''
	}
}

export function triggerFormEvents<T>(
	props: FormInputProps,
	value: T,
	options: TriggerOptions = {},
): void {
	if (props.disabled || props.readOnly) return
	const { onChange, onBlur } = props
	onChange?.(value)
	if (options.blur) {
		onBlur?.()
	}
}

export function triggerFormBlur(props: FormInputProps): void {
	if (props.disabled || props.readOnly) return
	const { onBlur } = props
	onBlur?.()
}

export function normalizeErrorMessages(errors?: readonly FormFieldError[]): string[] {
	if (!errors?.length) return []
	return errors
		.map((err) => (typeof err === 'string' ? err : err?.message))
		.map((msg) => msg?.trim())
		.filter(Boolean) as string[]
}

export function joinErrorMessages(errors?: readonly FormFieldError[]): string | null {
	const list = normalizeErrorMessages(errors)
	if (list.length === 0) return null
	return list.join('\n')
}
