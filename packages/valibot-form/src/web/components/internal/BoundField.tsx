import {
	memo,
	useContext,
	useId,
	type MemoExoticComponent,
	type ReactElement,
	type ReactNode,
} from 'react'
import type { AnyFieldApi } from '@tanstack/react-form'
import type { FieldNode } from '../../../core/fields'
import { useAutoFormContext } from './formContext'
import type { FormFieldError, RendererProps } from '../renders/types'
import { FieldRenderer } from './FieldRenderer'
import { UnionSelectionContext } from './unionSelectionContext'
import { fieldName, readPath, writePath, type FormFieldPath } from './fieldPath'
import { useFormTexts } from './formTexts'

export interface BoundFieldProps {
	node: FieldNode
	path: FormFieldPath
	disabled?: boolean
	readOnly?: boolean
	/** Structural controls such as a union discriminator own their transition. */
	onChange?: (value: unknown) => void
	children?: (props: RendererProps) => ReactNode
}

function BoundFieldImpl(props: BoundFieldProps): ReactElement | null {
	const { form } = useAutoFormContext()
	if (props.node.meta.hidden) return null
	const name = fieldName(props.path)
	if (name === undefined) return <LiteralField {...props} />
	return (
		<form.Field
			name={name}
			mode={
				props.node.kind === 'array' &&
				!(props.node.layout === 'picker' && props.node.item?.kind === 'picklist')
					? 'array'
					: 'value'
			}
		>
			{(field) => <BoundControl {...props} field={field} />}
		</form.Field>
	)
}

export const BoundField: MemoExoticComponent<(props: BoundFieldProps) => ReactElement | null> =
	memo(
		BoundFieldImpl,
		(a, b) =>
			a.node === b.node &&
			a.disabled === b.disabled &&
			a.readOnly === b.readOnly &&
			a.onChange === b.onChange &&
			a.children === b.children &&
			a.path.length === b.path.length &&
			a.path.every((part, index) => part === b.path[index]),
	)

function BoundControl({ field, ...props }: BoundFieldProps & { field: AnyFieldApi }) {
	const initializeUnion = useContext(UnionSelectionContext)
	const id = useId()
	const { node, path, children } = props
	const disabled = Boolean(props.disabled || node.meta.disabled)
	const readOnly = Boolean(props.readOnly || node.meta.readOnly)
	const errors = field.state.meta.errors as FormFieldError[]
	const locked = disabled || readOnly
	const descriptionId = scalarDescriptionId(node, id)
	const errorId = `${id}-errors`
	const beforeChange = () => {
		initializeUnion?.()
		if (field.state.meta.errorMap.onServer !== undefined) {
			field.setMeta((meta) => ({
				...meta,
				errorMap: { ...meta.errorMap, onServer: undefined },
			}))
		}
	}
	const rendererProps: RendererProps = {
		node,
		path,
		value: field.state.value,
		errors,
		inputProps: {
			name: field.name,
			id,
			errorId,
			descriptionId,
			'aria-invalid': errors.length > 0,
			'aria-describedby':
				[descriptionId, errors.length > 0 ? errorId : undefined].filter(Boolean).join(' ') ||
				undefined,
			disabled,
			readOnly,
			onChange: (value) => {
				if (locked) return
				beforeChange()
				;(props.onChange ?? field.handleChange)(value)
			},
			onBlur: () => {
				if (!locked) field.handleBlur()
			},
		},
		arrayActions:
			node.kind === 'array' || node.kind === 'union'
				? {
						push: (value) => {
							if (!locked) {
								beforeChange()
								field.pushValue(value)
							}
						},
						remove: (index) => {
							if (!locked) {
								beforeChange()
								void field.removeValue(index)
							}
						},
						move: (from, to) => {
							if (!locked) {
								beforeChange()
								field.moveValue(from, to)
							}
						},
					}
				: undefined,
	}
	return children ? children(rendererProps) : <FieldRenderer {...rendererProps} />
}

/**
 * TanStack's string paths cannot address keys such as "a.b" or "0" literally.
 * Keep these values in the same form store, updating the closest representable
 * ancestor. Do not register a misleading field name; server issues use the summary.
 */
function LiteralField(props: BoundFieldProps) {
	const { form } = useAutoFormContext()
	const texts = useFormTexts()
	const initializeUnion = useContext(UnionSelectionContext)
	const id = useId()
	let prefixLength = props.path.length - 1
	while (prefixLength > 0 && fieldName(props.path.slice(0, prefixLength)) === undefined)
		prefixLength--
	const ancestor = fieldName(props.path.slice(0, prefixLength))
	const tail = props.path.slice(prefixLength)
	const disabled = Boolean(props.disabled || props.node.meta.disabled)
	const readOnly = ancestor === undefined || Boolean(props.readOnly || props.node.meta.readOnly)
	const locked = disabled || readOnly
	const descriptionId = scalarDescriptionId(props.node, id)
	const update = (next: unknown) => {
		if (locked || ancestor === undefined) return
		initializeUnion?.()
		if (form.getFieldMeta(ancestor)?.errorMap.onServer !== undefined) {
			form.setFieldMeta(ancestor, (meta) => ({
				...meta,
				errorMap: { ...meta.errorMap, onServer: undefined },
			}))
		}
		if (props.onChange) {
			props.onChange(next)
			return
		}
		// Literal descendants share their representable ancestor’s atomic value boundary.
		form.setFieldValue(ancestor, (previous: unknown) => writePath(previous, tail, next))
	}
	return (
		<form.Subscribe selector={(state) => readPath(state.values, props.path)}>
			{(value) => {
				const items = Array.isArray(value) ? value : []
				const rendererProps: RendererProps = {
					// Without an addressable ancestor, preserve the value and explain why
					// editing is unavailable; never invent a root path or change its shape.
					node:
						ancestor === undefined
							? {
									...props.node,
									kind: 'unsupported',
									readOnly: true,
									reason: texts.locks.unaddressableRootKey,
								}
							: props.node,
					path: props.path,
					value,
					errors: [],
					inputProps: {
						name: id,
						id,
						errorId: `${id}-errors`,
						descriptionId,
						'aria-describedby': descriptionId,
						disabled,
						readOnly,
						onChange: update,
						onBlur: () => {
							if (locked || ancestor === undefined) return
							const field = form.getFieldInfo(ancestor).instance
							if (field && 'handleBlur' in field) (field as AnyFieldApi).handleBlur()
						},
					},
					arrayActions:
						ancestor !== undefined && (props.node.kind === 'array' || props.node.kind === 'union')
							? {
									push: (item) => update([...items, item]),
									remove: (index) => update(items.filter((_, i) => i !== index)),
									move: (from, to) => {
										const next = [...items]
										next.splice(to, 0, next.splice(from, 1)[0])
										update(next)
									},
								}
							: undefined,
				}
				return ancestor !== undefined && props.children ? (
					props.children(rendererProps)
				) : (
					<FieldRenderer {...rendererProps} />
				)
			}}
		</form.Subscribe>
	)
}

function scalarDescriptionId(node: FieldNode, id: string): string | undefined {
	return node.meta.description &&
		(node.kind === 'string' ||
			node.kind === 'number' ||
			node.kind === 'boolean' ||
			node.kind === 'picklist')
		? `${id}-description`
		: undefined
}
