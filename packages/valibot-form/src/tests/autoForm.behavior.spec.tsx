import type { AnyFormApi } from '@tanstack/react-form'
import { MantineProvider } from '@mantine/core'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as v from 'valibot'
import { extractFormFields, type FieldNode } from '../core/fields'
import { arrayMeta, formMeta, numberMeta, parseFormFields, picklistMeta, unionMeta } from '../core'
import {
	buildEditableConfigPatch,
	editableConfigPaths,
	type ScalarRendererProps,
	type ScalarRenderers,
	type SecretFieldOptions,
	defaultScalarRenderers,
} from '../web'
import { AutoForm, useAutoFormContext } from '../web/components/AutoForm'
import { FieldRenderer } from '../web/components/internal/FieldRenderer'

vi.mock('../web/components/internal/FieldRenderer', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../web/components/internal/FieldRenderer')>()
	return { ...actual, FieldRenderer: vi.fn(actual.FieldRenderer) }
})

let container: HTMLDivElement
let root: Root
let ctx: ReturnType<typeof useAutoFormContext>

function FormObserver(): null {
	ctx = useAutoFormContext()
	return null
}

beforeEach(() => {
	vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
	Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
		configurable: true,
		value: vi.fn(),
	})
	vi.stubGlobal(
		'ResizeObserver',
		class {
			observe() {}
			unobserve() {}
			disconnect() {}
		},
	)
	vi.stubGlobal(
		'matchMedia',
		vi.fn(() => ({
			matches: false,
			addEventListener() {},
			removeEventListener() {},
			addListener() {},
			removeListener() {},
		})),
	)
	container = document.createElement('div')
	document.body.append(container)
	root = createRoot(container)
})

afterEach(async () => {
	await act(async () => root.unmount())
	container.remove()
	vi.unstubAllGlobals()
})

async function mount(
	defaultValues: Record<string, unknown>,
	fields?: readonly FieldNode[],
	onSubmit?: (formApi: AnyFormApi) => void,
	onChange?: () => void,
	renderers?: ScalarRenderers,
	secretFields?: SecretFieldOptions,
) {
	const schema = v.object({
		database: v.object({ host: v.string(), user: v.string() }),
		servers: v.array(v.object({ host: v.string() })),
	})
	const submitted = vi.fn()
	await act(async () =>
		root.render(
			<MantineProvider>
				<AutoForm
					fields={fields ?? extractFormFields(schema)}
					renderers={renderers}
					secretFields={secretFields}
					formOptions={{
						defaultValues,
						listeners: { onChange },
						onSubmit: ({ value, formApi }: { value: unknown; formApi: AnyFormApi }) => {
							submitted(value)
							onSubmit?.(formApi)
						},
					}}
				>
					<AutoForm.Fields />
					<FormObserver />
					<AutoForm.Actions>
						{({ reset }) => (
							<button type="button" onClick={() => reset()}>
								Reset
							</button>
						)}
					</AutoForm.Actions>
					<button type="submit">Save</button>
				</AutoForm>
			</MantineProvider>,
		),
	)
	return submitted
}

function input(name: string) {
	const element = container.querySelector<HTMLInputElement>(`input[name="${name}"]`)
	expect(element, `input ${name} must be rendered`).not.toBeNull()
	return element!
}

async function edit(name: string, value: string) {
	await editElement(input(name), value)
}

async function editElement(element: HTMLInputElement, value: string) {
	await act(async () => {
		Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(element, value)
		element.dispatchEvent(new Event('input', { bubbles: true }))
	})
}

async function clickButton(label: string, index = 0) {
	const buttons = [...container.querySelectorAll('button')].filter(
		(button) => button.getAttribute('aria-label') === label || button.textContent === label,
	)
	expect(buttons[index], `button ${label} ${index} must exist`).toBeDefined()
	await act(async () => buttons[index]!.click())
}

const defaults = () => ({
	database: { host: 'db.local', user: 'reader' },
	servers: [{ host: 'one' }, { host: 'two' }, { host: 'three' }],
})

describe('AutoForm field binding', () => {
	it('tracks nested blur independently and resets values and leaf metadata', async () => {
		await mount(defaults())
		await act(async () =>
			input('database.host').dispatchEvent(new FocusEvent('focusout', { bubbles: true })),
		)
		expect(ctx.form.getFieldMeta('database.host')?.isBlurred).toBe(true)
		expect(ctx.form.getFieldMeta('database.user')?.isBlurred).toBe(false)
		await edit('database.host', 'db.changed')
		expect(ctx.form.state.values).toEqual({
			...defaults(),
			database: { host: 'db.changed', user: 'reader' },
		})
		await clickButton('Reset')
		expect(input('database.host').value).toBe('db.local')
		expect(ctx.form.getFieldMeta('database.host')?.isBlurred).toBe(false)
		expect(ctx.form.state.isDirty).toBe(false)
	})

	it('shows full-path server errors and permits a corrected submission', async () => {
		const submitted = await mount(defaults())
		await act(async () =>
			ctx.form.setErrorMap({ onServer: { fields: { 'database.host': 'Host rejected' } } } as never),
		)
		expect(container.textContent).toContain('Host rejected')
		expect(ctx.form.getFieldMeta('database.host')?.errors).toContain('Host rejected')
		expect(ctx.form.getFieldMeta('database.user')?.errors).toEqual([])
		await edit('database.host', 'accepted.local')
		expect(container.textContent).not.toContain('Host rejected')
		await clickButton('Save')
		expect(submitted).toHaveBeenCalledWith({
			...defaults(),
			database: { host: 'accepted.local', user: 'reader' },
		})
	})

	it('clears only an edited leaf server issue while preserving an independent sibling issue', async () => {
		await mount(defaults())
		await act(async () =>
			ctx.form.setErrorMap({
				onServer: {
					fields: {
						'database.host': 'Host rejected',
						'database.user': 'User rejected',
					},
				},
			} as never),
		)
		await edit('database.host', 'fixed')
		expect(ctx.form.getFieldMeta('database.host')?.errors).toEqual([])
		expect(ctx.form.getFieldMeta('database.user')?.errors).toContain('User rejected')
		expect(container.textContent).toContain('User rejected')
	})

	it('edits, moves and removes object array rows and submits the resulting order', async () => {
		const submitted = await mount(defaults())
		await edit('servers[1].host', 'two.changed')
		await clickButton('上移', 1)
		expect(input('servers[0].host').value).toBe('two.changed')
		expect(input('servers[1].host').value).toBe('one')
		await clickButton('删除', 1)
		expect(input('servers[1].host').value).toBe('three')
		await clickButton('Save')
		expect(submitted).toHaveBeenCalledWith({
			...defaults(),
			servers: [{ host: 'two.changed' }, { host: 'three' }],
		})
		await clickButton('Reset')
		expect(input('servers[2].host').value).toBe('three')
		expect(ctx.form.state.values).toEqual(defaults())
	})

	it('moves array leaf interaction metadata and invalidates affected server errors without restoring stale paths', async () => {
		await mount(defaults())
		await act(async () => {
			input('servers[1].host').dispatchEvent(new FocusEvent('focusout', { bubbles: true }))
			ctx.form.setErrorMap({
				onServer: { fields: { 'servers[1].host': 'Second host rejected' } },
			} as never)
		})
		await clickButton('上移', 1)
		expect(input('servers[0].host').value).toBe('two')
		expect(ctx.form.getFieldMeta('servers[0].host')?.isBlurred).toBe(true)
		expect(ctx.form.getFieldMeta('servers[1].host')?.isBlurred).toBe(false)
		expect(ctx.form.getFieldMeta('servers[0].host')?.errors).toEqual([])
		expect(ctx.form.getFieldMeta('servers[1].host')?.errors).toEqual([])
		await edit('database.user', 'new-user')
		expect(ctx.form.getFieldMeta('servers[0].host')?.errors).toEqual([])
		expect(ctx.form.getFieldMeta('servers[1].host')?.errors).toEqual([])
	})

	it('routes a server issue to an object array leaf without marking sibling rows invalid', async () => {
		await mount(defaults())
		await act(async () =>
			ctx.form.setErrorMap({
				onServer: { fields: { 'servers[1].host': 'Second host rejected' } },
			} as never),
		)
		expect(container.textContent).toContain('Second host rejected')
		expect(ctx.form.getFieldMeta('servers[1].host')?.errors).toContain('Second host rejected')
		expect(ctx.form.getFieldMeta('servers[0].host')?.errors).toEqual([])
		await clickButton('删除', 0)
		expect(input('servers[0].host').value).toBe('two')
		expect(ctx.form.getFieldMeta('servers[0].host')?.errors).toEqual([])
		expect(ctx.form.getFieldMeta('servers[1].host')?.errors).toEqual([])
		await act(async () =>
			ctx.form.setErrorMap({
				onServer: { fields: { 'servers[0].host': 'Updated path rejected' } },
			} as never),
		)
		expect(ctx.form.getFieldMeta('servers[0].host')?.errors).toContain('Updated path rejected')
		expect(ctx.form.getFieldMeta('servers[1].host')?.errors).toEqual([])
		await edit('servers[0].host', 'two.fixed')
		expect(container.textContent).not.toContain('Updated path rejected')
		expect(container.textContent).not.toContain('Second host rejected')
	})
})

describe('AutoForm structured editor drafts', () => {
	it('preserves inactive union branches during editing and discards them on reset', async () => {
		const fields = extractFormFields(
			v.object({
				connection: v.pipe(
					v.variant('type', [
						v.object({ type: v.literal('local'), file: v.string() }),
						v.object({ type: v.literal('remote'), url: v.string() }),
					]),
					unionMeta({ control: 'radio', preserve: true }),
				),
			}),
		)
		await mount({ connection: { type: 'local', file: 'initial.db' } }, fields)
		const selectBranch = async (index: number) => {
			const radio = container.querySelectorAll<HTMLInputElement>('input[type="radio"]')[index]
			expect(radio).toBeDefined()
			await act(async () => radio!.click())
		}
		await edit('connection.file', 'draft.db')
		await selectBranch(1)
		await edit('connection.url', 'https://draft.example')
		await selectBranch(0)
		expect(input('connection.file').value).toBe('draft.db')
		await clickButton('Reset')
		expect(input('connection.file').value).toBe('initial.db')
		await selectBranch(1)
		expect(input('connection.url').value).toBe('')
		await clickButton('Reset')
		expect(input('connection.file').value).toBe('initial.db')
	})

	it('renames record keys and edits literal dotted and numeric keys without creating nested values', async () => {
		const fields = extractFormFields(v.object({ labels: v.record(v.string(), v.string()) }))
		const initial = { labels: { alpha: 'first', 'x.y': 'dotted', '0': 'numeric' } }
		const submitted = await mount(initial, fields)
		const byValue = (value: string) => {
			const element = [...container.querySelectorAll<HTMLInputElement>('input')].find(
				(el) => el.value === value,
			)
			expect(element, `input value ${value} must exist`).toBeDefined()
			return element!
		}
		await editElement(byValue('alpha'), 'beta')
		await editElement(byValue('dotted'), 'dotted.changed')
		await editElement(byValue('numeric'), 'numeric.changed')
		await clickButton('Save')
		expect(submitted).toHaveBeenCalledWith({
			labels: { beta: 'first', 'x.y': 'dotted.changed', '0': 'numeric.changed' },
		})
		await clickButton('Reset')
		expect(ctx.form.state.values).toEqual(initial)
		expect(byValue('alpha')).toBeDefined()
	})
})

it('invalidates inactive union drafts when onSubmit resets its supplied formApi', async () => {
	const fields = extractFormFields(
		v.object({
			connection: v.pipe(
				v.variant('type', [
					v.object({ type: v.literal('local'), file: v.string() }),
					v.object({ type: v.literal('remote'), url: v.string() }),
				]),
				unionMeta({ control: 'radio', preserve: true }),
			),
		}),
	)
	const submitted = await mount(
		{ connection: { type: 'local', file: 'initial.db' } },
		fields,
		(formApi) => formApi.reset(),
	)
	const selectBranch = async (index: number) => {
		await act(async () =>
			container.querySelectorAll<HTMLInputElement>('input[type="radio"]')[index]!.click(),
		)
	}
	await selectBranch(1)
	await edit('connection.url', 'https://draft.example')
	await selectBranch(0)
	await clickButton('Save')
	expect(submitted).toHaveBeenCalledOnce()
	await selectBranch(1)
	expect(input('connection.url').value).toBe('')
})

it('preserves unaddressable root keys read-only while safe sibling edits still notify and submit', async () => {
	// TanStack cannot address literal dotted/numeric/empty root keys or replace
	// the whole root through a field path. Rendering them read-only prevents
	// accidental nested writes; literal keys below a safe parent remain editable.
	const fields = extractFormFields(
		v.object({
			'x.y': v.string(),
			'0': v.string(),
			'': v.pipe(v.string(), v.title('Empty root key')),
			normal: v.string(),
		}),
	)
	const initial = { 'x.y': 'dotted', '0': 'numeric', '': 'empty-key', normal: 'unchanged' }
	const onChange = vi.fn()
	const submitted = await mount(initial, fields, undefined, onChange)
	const editableInputs = [...container.querySelectorAll<HTMLInputElement>('input')].filter(
		(element) => !element.readOnly && !element.disabled,
	)
	expect(editableInputs.map((element) => element.name)).toEqual(['normal'])
	expect(container.textContent).toContain('Empty root key')
	expect(ctx.form.state.values).toEqual(initial)
	expect(ctx.form.state.isDirty).toBe(false)
	await edit('normal', 'edited')
	expect(ctx.form.state.values).toEqual({ ...initial, normal: 'edited' })
	expect(ctx.form.state.isDirty).toBe(true)
	expect(onChange).toHaveBeenCalled()
	await clickButton('Save')
	expect(submitted).toHaveBeenCalledWith({ ...initial, normal: 'edited' })
	await clickButton('Reset')
	expect(ctx.form.state.values).toEqual(initial)
	expect(ctx.form.state.isDirty).toBe(false)
})

it('initializes the selected discriminator when editing an initially empty union', async () => {
	const fields = extractFormFields(
		v.object({
			connection: v.pipe(
				v.variant('type', [
					v.object({ type: v.literal('local'), file: v.string() }),
					v.object({ type: v.literal('remote'), url: v.string() }),
				]),
				unionMeta({ control: 'radio' }),
			),
		}),
	)
	const submitted = await mount({ connection: {} }, fields)
	await edit('connection.file', 'created.db')
	await clickButton('Save')
	expect(submitted).toHaveBeenCalledWith({ connection: { type: 'local', file: 'created.db' } })
})

it.each(['readOnly', 'disabled', 'hidden'] as const)(
	'respects %s metadata on same-path union branch controls',
	async (flag) => {
		const fields = extractFormFields(
			v.object({
				setting: v.union([v.pipe(v.string(), formMeta({ [flag]: true })), v.number()]),
			}),
		)
		const union = fields[0]!
		expect(union.kind).toBe('union')
		if (union.kind !== 'union') throw new Error('Expected union plan')
		const branch = union.branches[0]!.fields[0]!
		expect(branch.replaceValue).toBe(true)
		const submitted = await mount({ setting: 'original' }, fields, undefined, undefined, {
			string: (props) => (
				<>
					<defaultScalarRenderers.string {...props} />
					<button type="button" onClick={() => props.inputProps.onChange?.('changed')}>
						Change from renderer
					</button>
				</>
			),
		})
		const control = container.querySelector<HTMLInputElement>('input[name="setting"]')
		expect(flag === 'hidden' ? control === null : control?.[flag]).toBe(true)
		if (flag !== 'hidden') {
			await edit('setting', 'attempted')
			await clickButton('Change from renderer')
		}
		await clickButton('Save')
		expect(submitted).toHaveBeenCalledWith({ setting: 'original' })
	},
)

it('restores record row order together with values on reset', async () => {
	const fields = extractFormFields(v.object({ labels: v.record(v.string(), v.string()) }))
	await mount({ labels: { alpha: 'first', beta: 'second' } }, fields)
	const valueOrder = () =>
		[...container.querySelectorAll<HTMLInputElement>('input[name^="labels."]')].map(
			(element) => element.name,
		)
	await clickButton('上移', 1)
	expect(valueOrder()).toEqual(['labels.beta', 'labels.alpha'])
	await clickButton('Reset')
	expect(valueOrder()).toEqual(['labels.alpha', 'labels.beta'])
})

it('initializes union selection for deep fields and native array edits while retaining leaf metadata', async () => {
	const fields = extractFormFields(
		v.object({
			connection: v.variant('type', [
				v.object({
					type: v.literal('local'),
					details: v.object({ host: v.string() }),
					servers: v.pipe(
						v.array(v.object({ host: v.string() })),
						arrayMeta({ addLabel: 'Add server', defaultItem: { host: 'new' } }),
					),
				}),
				v.object({ type: v.literal('remote'), url: v.string() }),
			]),
		}),
	)
	await mount({ connection: {} }, fields)
	expect(ctx.form.state.isDirty).toBe(false)
	await edit('connection.details.host', 'nested')
	expect(ctx.form.state.values).toEqual({
		connection: { type: 'local', details: { host: 'nested' } },
	})
	expect(ctx.form.getFieldMeta('connection.details.host')?.isDirty).toBe(true)
	await clickButton('Reset')
	expect(ctx.form.state.values).toEqual({ connection: {} })
	expect(ctx.form.state.isDirty).toBe(false)
	await clickButton('Add server')
	expect(ctx.form.state.values).toEqual({
		connection: { type: 'local', servers: [{ host: 'new' }] },
	})
})

it('composes initialization of nested union selections on the first leaf edit', async () => {
	const fields = extractFormFields(
		v.object({
			connection: v.variant('type', [
				v.object({
					type: v.literal('local'),
					transport: v.variant('mode', [
						v.object({ mode: v.literal('socket'), host: v.string() }),
						v.object({ mode: v.literal('file'), file: v.string() }),
					]),
				}),
				v.object({ type: v.literal('remote'), url: v.string() }),
			]),
		}),
	)
	const submitted = await mount({ connection: { transport: {} } }, fields)
	await edit('connection.transport.host', 'nested')
	expect(ctx.form.getFieldMeta('connection.transport.host')?.isDirty).toBe(true)
	await clickButton('Save')
	expect(submitted).toHaveBeenCalledWith({
		connection: { type: 'local', transport: { mode: 'socket', host: 'nested' } },
	})
})

it('isolates object and array edits from sibling field renderers', async () => {
	await mount(defaults())
	const renders = vi.mocked(FieldRenderer)
	renders.mockClear()
	await edit('database.host', 'updated')
	expect(renders.mock.calls.length).toBeLessThanOrEqual(2)
	expect(renders.mock.calls.map(([props]) => props.path.join('.'))).toContain('database.host')
	expect(
		renders.mock.calls.every(([props]) =>
			['database', 'database.host'].includes(props.path.join('.')),
		),
	).toBe(true)
	renders.mockClear()
	await edit('servers[1].host', 'updated')
	expect(renders.mock.calls.length).toBeLessThanOrEqual(2)
	expect(renders.mock.calls.map(([props]) => props.path.join('.'))).toContain('servers.1.host')
	expect(
		renders.mock.calls.every(([props]) =>
			['servers.1', 'servers.1.host'].includes(props.path.join('.')),
		),
	).toBe(true)
})

it('isolates union and record edits from sibling field renderers', async () => {
	const fields = extractFormFields(
		v.object({
			connection: v.pipe(
				v.variant('type', [
					v.object({ type: v.literal('local'), file: v.string(), user: v.string() }),
					v.object({ type: v.literal('remote'), url: v.string() }),
				]),
				unionMeta({ control: 'radio' }),
			),
			labels: v.record(v.string(), v.string()),
		}),
	)
	await mount(
		{ connection: { type: 'local', file: 'a', user: 'b' }, labels: { a: 'a', b: 'b', c: 'c' } },
		fields,
	)
	const renders = vi.mocked(FieldRenderer)
	renders.mockClear()
	await edit('connection.file', 'changed')
	expect(renders.mock.calls.length).toBeLessThanOrEqual(2)
	expect(renders.mock.calls.map(([props]) => props.path.join('.'))).toContain('connection.file')
	expect(
		renders.mock.calls.every(([props]) =>
			['connection', 'connection.file'].includes(props.path.join('.')),
		),
	).toBe(true)
	renders.mockClear()
	await edit('labels.a', 'changed')
	expect(renders.mock.calls.length).toBeLessThanOrEqual(2)
	expect(renders.mock.calls.map(([props]) => props.path.join('.'))).toContain('labels.a')
	expect(
		renders.mock.calls.every(([props]) => ['labels', 'labels.a'].includes(props.path.join('.'))),
	).toBe(true)
})

it('invalidates only the atomic ancestor server issue when editing a literal record key', async () => {
	const fields = extractFormFields(
		v.object({ labels: v.record(v.string(), v.string()), title: v.string() }),
	)
	await mount({ labels: { 'x.y': 'old' }, title: 'title' }, fields)
	await act(async () =>
		ctx.form.setErrorMap({
			onServer: { fields: { labels: 'Record rejected', title: 'Title rejected' } },
		} as never),
	)
	const control = [...container.querySelectorAll<HTMLInputElement>('input')].find(
		(el) => el.value === 'old',
	)!
	await editElement(control, 'fixed')
	expect(ctx.form.getFieldMeta('labels')?.errors).toEqual([])
	expect(ctx.form.getFieldMeta('title')?.errors).toContain('Title rejected')
})

it.each([false, true])(
	'associates picker array errors with its focusable input (create=%s)',
	async (create) => {
		const fields = extractFormFields(
			v.object({
				tags: v.pipe(
					v.array(
						v.pipe(v.picklist(['alpha', 'beta']), picklistMeta({ searchable: true, create })),
					),
					arrayMeta({ layout: 'picker' }),
				),
			}),
		)
		await mount({ tags: ['alpha'] }, fields)
		await act(async () =>
			ctx.form.setErrorMap({ onServer: { fields: { tags: 'Tags rejected' } } } as never),
		)
		const control = container.querySelector<HTMLInputElement>('input:not([type="hidden"])')!
		expect(control.getAttribute('aria-invalid')).toBe('true')
		const errorId = control.getAttribute('aria-describedby')!
		expect(errorId).toBeTruthy()
		expect(document.getElementById(errorId)?.textContent).toBe('Tags rejected')
		expect(container.textContent?.match(/Tags rejected/g)).toHaveLength(1)
		await clickButton('Reset')
		expect(control.getAttribute('aria-describedby')).toBeNull()
	},
)

it('keeps numeric and text picklist choices distinct through selection and reset', async () => {
	const fields = extractFormFields(
		v.object({
			level: v.pipe(
				v.picklist([1, '1', '"1"']),
				picklistMeta({
					disabled: ['1'],
					entries: [
						{ value: 1, label: 'Number' },
						{ value: '1', label: 'Text' },
					],
				}),
			),
		}),
	)
	await mount({ level: '1' }, fields)
	const control = container.querySelector<HTMLInputElement>('input:not([type="hidden"])')!
	expect(control.value).toBe('Text')
	await act(async () => control.click())
	const options = [...document.querySelectorAll<HTMLElement>('[role="option"]')]
	expect(options).toHaveLength(3)
	expect(
		options.find((option) => option.textContent === 'Text')?.hasAttribute('data-combobox-disabled'),
	).toBe(true)
	await act(async () => options.find((option) => option.textContent === 'Number')!.click())
	expect(ctx.form.state.values.level).toBe(1)
	await clickButton('Reset')
	expect(ctx.form.state.values.level).toBe('1')
	expect(control.value).toBe('Text')
})

it.each([false, true])(
	'keeps numeric/text twins in a picker array while adding another choice (create=%s)',
	async (create) => {
		const fields = extractFormFields(
			v.object({
				levels: v.pipe(
					v.array(v.pipe(v.picklist([1, '1', 'next']), picklistMeta({ create }))),
					v.maxLength(3),
					arrayMeta({ layout: 'picker' }),
				),
			}),
		)
		await mount({ levels: [1, '1'] }, fields)
		const control = container.querySelector<HTMLInputElement>('input:not([type="hidden"])')!
		await act(async () => {
			control.focus()
			control.click()
		})
		const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
			(item) => item.textContent === 'next',
		)
		expect(option).toBeDefined()
		if (create) {
			await editElement(control, 'custom')
			await act(async () => {
				control.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
			})
		} else {
			await act(async () => option!.click())
		}
		expect(ctx.form.state.values.levels).toEqual([1, '1', create ? 'custom' : 'next'])
	},
)

it('renders select option descriptions and accepts a real dropdown selection', async () => {
	const fields = extractFormFields(
		v.object({
			role: v.pipe(
				v.picklist(['reader', 'writer']),
				picklistMeta({
					entries: [
						{ value: 'reader', label: 'Reader', description: 'Read access' },
						{ value: 'writer', label: 'Writer', description: 'Write access' },
					],
				}),
			),
		}),
	)
	await mount({ role: 'reader' }, fields)
	const control = container.querySelector<HTMLInputElement>('input:not([type="hidden"])')!
	await act(async () => control.click())
	expect(document.body.textContent).toContain('Write access')
	const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((el) =>
		el.textContent?.includes('Write access'),
	)!
	expect(option).toBeDefined()
	await act(async () => option.click())
	expect(ctx.form.state.values.role).toBe('writer')
})

it.each(['删除', '上移', '添加Servers'])(
	'invalidates an array structural error on %s',
	async (operation) => {
		await mount(defaults())
		await act(async () =>
			ctx.form.setErrorMap({
				onServer: { fields: { servers: 'Array rejected', 'database.user': 'User rejected' } },
			} as never),
		)
		await clickButton(operation, operation === '添加Servers' ? 0 : 1)
		expect(ctx.form.getFieldMeta('servers')?.errors).toEqual([])
		expect(ctx.form.getFieldMeta('database.user')?.errors).toContain('User rejected')
	},
)

it.each(['select', 'radio', 'segmented'] as const)(
	'associates union selector errors (%s)',
	async (control) => {
		const fields = extractFormFields(
			v.object({
				connection: v.pipe(
					v.variant('type', [
						v.object({ type: v.literal('local'), file: v.string() }),
						v.object({ type: v.literal('remote'), url: v.string() }),
					]),
					unionMeta({ control }),
				),
			}),
		)
		await mount({ connection: { type: 'local', file: 'a' } }, fields)
		await act(async () =>
			ctx.form.setErrorMap({
				onServer: { fields: { connection: 'Connection rejected' } },
			} as never),
		)
		const selector = container.querySelector<HTMLElement>(
			'[aria-invalid="true"][aria-describedby]',
		)!
		expect(selector).not.toBeNull()
		expect(
			document.getElementById(selector.getAttribute('aria-describedby')!)?.textContent,
		).toContain('Connection rejected')
	},
)

it.each([false, true])(
	'shares generated schema defaults across fields, context and reset (explicit undefined=%s)',
	async (explicitUndefined) => {
		let generated = 0
		const defaultToken = vi.fn(() => `generated-${++generated}`)
		const schema = v.object({ token: v.optional(v.string(), defaultToken) })
		const render = () => (
			<MantineProvider>
				<AutoForm
					schema={schema}
					formOptions={explicitUndefined ? { defaultValues: undefined } : undefined}
				>
					<AutoForm.Fields />
					<FormObserver />
				</AutoForm>
			</MantineProvider>
		)
		await act(async () => root.render(render()))
		const initial = input('token').value
		expect(initial).toBe('generated-1')
		expect(ctx.defaultValues).toEqual({ token: initial })
		expect(ctx.form.state.values).toEqual(ctx.defaultValues)
		await edit('token', 'edited')
		await act(async () => root.render(render()))
		expect(input('token').value).toBe('edited')
		await act(async () => ctx.reset())
		expect(input('token').value).toBe(initial)
		expect(defaultToken).toHaveBeenCalledOnce()
	},
)

it('preserves array operations for same-path union replacements', async () => {
	const fields = extractFormFields(
		v.object({
			setting: v.union([
				v.pipe(
					v.array(v.object({ host: v.string() })),
					arrayMeta({ addLabel: 'Add row', defaultItem: { host: 'new' } }),
				),
				v.string(),
			]),
		}),
	)
	const union = fields[0]!
	if (union.kind !== 'union') throw new Error('Expected union')
	const branch = union.branches[0]!.fields[0]!
	expect(branch.replaceValue).toBe(true)
	if (branch.node.kind !== 'array') throw new Error('Expected array')
	const submitted = await mount({ setting: [{ host: 'first' }, { host: 'second' }] }, fields)
	await clickButton('Add row')
	await clickButton('上移', 2)
	await clickButton('删除', 0)
	await edit('setting[0].host', 'changed')
	await clickButton('Save')
	expect(submitted).toHaveBeenCalledWith({ setting: [{ host: 'changed' }, { host: 'second' }] })
	await clickButton('Reset')
	expect(ctx.form.state.values).toEqual({ setting: [{ host: 'first' }, { host: 'second' }] })
})

it('preserves structural array edits under literal record keys', async () => {
	const fields = extractFormFields(
		v.object({
			labels: v.record(
				v.string(),
				v.pipe(
					v.array(v.object({ host: v.string() })),
					arrayMeta({ addLabel: 'Add literal row', defaultItem: { host: 'new' } }),
				),
			),
		}),
	)
	const record = fields[0]!
	if (record.kind !== 'record' || record.value?.kind !== 'array')
		throw new Error('Expected record array')
	const initial = { labels: { 'x.y': [{ host: 'first' }, { host: 'second' }] } }
	const submitted = await mount(initial, fields)
	await clickButton('Add literal row')
	await clickButton('下移', 0)
	await clickButton('删除', 0)
	await clickButton('Save')
	expect(submitted).toHaveBeenCalledWith({
		labels: { 'x.y': [{ host: 'first' }, { host: 'new' }] },
	})
	await clickButton('Reset')
	expect(ctx.form.state.values).toEqual(initial)
})

it('submits draft input without applying schema transforms and awaits the callback', async () => {
	const schema = v.object({ count: v.pipe(v.string(), v.transform(Number)) })
	let finish!: () => void
	const pending = new Promise<void>((resolve) => {
		finish = resolve
	})
	const onSubmit = vi.fn(({ value }: { value: { count: string } }) => {
		expect(value).toEqual({ count: '12' })
		return pending
	})
	await act(() =>
		root.render(
			<AutoForm schema={schema} formOptions={{ defaultValues: { count: '12' }, onSubmit }}>
				<FormObserver />
			</AutoForm>,
		),
	)
	let submission!: Promise<void>
	await act(async () => {
		submission = ctx.submit()
		await Promise.resolve()
	})
	expect(onSubmit).toHaveBeenCalledTimes(1)
	let settled = false
	void submission.then((): void => {
		settled = true
		return undefined
	})
	expect(settled).toBe(false)
	await act(async () => {
		finish()
		await submission
	})
	expect(ctx.form.state.values).toEqual({ count: '12' })
	expect(settled).toBe(true)
})

it('returns submission rejection to imperative callers', async () => {
	const failure = new Error('save failed')
	await act(() =>
		root.render(
			<AutoForm
				fields={[]}
				formOptions={{
					defaultValues: {},
					onSubmit: async () => {
						throw failure
					},
				}}
			>
				<FormObserver />
			</AutoForm>,
		),
	)
	await act(async () => {
		await expect(ctx.submit()).rejects.toBe(failure)
	})
})

it('uses an instance number renderer for confirmed and pending port rows', async () => {
	const schema = v.object({ ports: v.array(v.pipe(v.number(), v.integer())) })
	const defaultValues = { ports: [3000, 4000] }
	function PortControl(props: ScalarRendererProps<'number'>) {
		return (
			<div data-port-path={JSON.stringify(props.path)} data-integer={String(props.node.integer)}>
				<defaultScalarRenderers.number {...props} />
			</div>
		)
	}
	const submitted = await mount(defaultValues, extractFormFields(schema), undefined, undefined, {
		number: PortControl,
	})
	const pending = () => container.querySelector<HTMLInputElement>('[data-port-path="[]"] input')!
	expect(
		container.querySelector('[data-port-path=\'["ports",0]\']')?.getAttribute('data-integer'),
	).toBe('true')
	await editElement(pending(), '8080')
	expect(ctx.form.state.values).toEqual(defaultValues)
	await act(async () =>
		pending().dispatchEvent(
			new KeyboardEvent('keydown', {
				key: 'Enter',
				bubbles: true,
				cancelable: true,
			}),
		),
	)
	expect(input('ports[2]').value).toBe('8080')
	await clickButton('上移', 2)
	expect(input('ports[1]').value).toBe('8080')
	await act(async () =>
		ctx.form.setErrorMap({ onServer: { fields: { 'ports[1]': 'Port in use' } } } as never),
	)
	expect(input('ports[1]').getAttribute('aria-invalid')).toBe('true')
	expect(input('ports[0]').getAttribute('aria-invalid')).not.toBe('true')
	expect(input('ports[2]').getAttribute('aria-invalid')).not.toBe('true')
	await clickButton('删除', 1)
	expect(container.textContent).not.toContain('Port in use')
	await editElement(pending(), '9090')
	await clickButton('Save')
	expect(submitted).toHaveBeenCalledWith(defaultValues)
	await clickButton('Reset')
	expect(pending().value).toBe('0')
	expect(ctx.form.state.values).toEqual(defaultValues)
})

it('honors the declared variant key and submits only the active strict branch', async () => {
	const schema = v.strictObject({
		destination: v.pipe(
			v.variant('mode', [
				v.strictObject({
					mode: v.literal(1),
					path: v.string(),
					fixed: v.optional(v.literal(true)),
				}),
				v.strictObject({
					mode: v.literal('1'),
					topic: v.string(),
					fixed: v.optional(v.literal(false)),
				}),
			]),
			unionMeta({ control: 'radio', preserve: true }),
		),
	})
	const initial = { destination: { mode: 1, path: 'reports.json' } }
	const submitted = await mount(initial, extractFormFields(schema))
	const select = (index: number) =>
		act(async () =>
			container.querySelectorAll<HTMLInputElement>('input[type="radio"]')[index]!.click(),
		)
	await select(1)
	await edit('destination.topic', 'alerts')
	await clickButton('Save')
	const queue = { destination: { mode: '1', topic: 'alerts' } }
	expect(submitted).toHaveBeenLastCalledWith(queue)
	expect(v.parse(schema, submitted.mock.lastCall![0])).toEqual(queue)
	await select(0)
	expect(input('destination.path').value).toBe('reports.json')
	expect(ctx.form.state.values).toEqual(initial)
	await clickButton('Reset')
	await select(1)
	expect(input('destination.topic').value).toBe('')
})

it('leaves a union unchanged when switching would discard protected values or require a read-only value', async () => {
	const branches = v.pipe(
		v.variant('mode', [
			v.strictObject({
				mode: v.literal('local'),
				file: v.string(),
				token: v.pipe(v.optional(v.string()), formMeta({ hidden: true })),
			}),
			v.strictObject({ mode: v.literal('remote'), url: v.string(), fixed: v.literal(true) }),
		]),
		unionMeta({ control: 'radio' }),
	)
	const fields = extractFormFields(v.object({ destination: branches }))
	const saved = { destination: { mode: 'local', file: 'data', token: 'keep' } }
	await mount(saved, fields)
	const switchAway = () =>
		act(async () => container.querySelectorAll<HTMLInputElement>('input[type="radio"]')[1]!.click())
	await switchAway()
	expect(container.textContent).toContain('当前选项包含受保护的值')
	expect(ctx.form.state.values).toEqual(saved)
	const withoutToken = { destination: { mode: 'local', file: 'data' } }
	await act(async () => ctx.reset(withoutToken))
	await switchAway()
	expect(container.textContent).toContain('目标选项缺少必填的只读值')
	expect(ctx.form.state.values).toEqual(withoutToken)
})

it('selects, saves and restores both inputs of an optional false-or-object union', async () => {
	const schema = v.object({
		prometheus: v.optional(
			v.union([v.literal(false), v.object({ path: v.optional(v.string(), '/metrics') })]),
			false,
		),
	})
	const initial = { prometheus: { path: '/saved' } }
	const submitted = await mount(initial, parseFormFields(extractFormFields(schema)))
	const select = async (index: number) => {
		const control = container.querySelector<HTMLInputElement>('input[placeholder="选择类型"]')!
		await act(async () => control.click())
		const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')][index]!
		await act(async () => option.click())
	}
	expect(input('prometheus.path').value).toBe('/saved')
	await edit('prometheus.path', '/draft')
	await select(0)
	await clickButton('Save')
	expect(submitted).toHaveBeenLastCalledWith({ prometheus: false })
	expect(v.parse(schema, submitted.mock.lastCall![0])).toEqual({ prometheus: false })
	await select(1)
	expect(input('prometheus.path').value).toBe('/draft')
	await act(async () => ctx.reset({ prometheus: false }))
	await select(1)
	expect(input('prometheus.path').value).toBe('')
	await act(async () => ctx.reset({}))
	expect(ctx.form.state.values).toEqual({})
	await select(0)
	expect(ctx.form.state.values).toEqual({ prometheus: false })
})

it('preserves inactive branch drafts across equivalent field projections until reset', async () => {
	const schema = v.object({
		destination: v.pipe(
			v.variant('kind', [
				v.strictObject({ kind: v.literal('file'), path: v.string() }),
				v.strictObject({ kind: v.literal('queue'), topic: v.string() }),
			]),
			unionMeta({ control: 'radio', preserve: true }),
		),
	})
	const fields = extractFormFields(schema)
	const initial = { destination: { kind: 'file', path: 'saved' } }
	const select = (index: number) =>
		act(async () =>
			container.querySelectorAll<HTMLInputElement>('input[type="radio"]')[index]!.click(),
		)
	await mount(initial, fields)
	await edit('destination.path', 'file draft')
	await select(1)
	await edit('destination.topic', 'queue draft')
	await mount(initial, parseFormFields(fields))
	expect(input('destination.topic').value).toBe('queue draft')
	await select(0)
	expect(input('destination.path').value).toBe('file draft')
	await clickButton('Reset')
	expect(input('destination.path').value).toBe('saved')
	await select(1)
	expect(input('destination.topic').value).toBe('')
})

it('limits atomic union and array writes to represented branches with editable saved values', () => {
	const member = v.union([
		v.literal(false),
		v.object({
			path: v.string(),
			token: v.pipe(v.optional(v.string()), formMeta({ hidden: true })),
		}),
	])
	const fields = extractFormFields(
		v.object({ entry: member, rows: v.array(member), title: v.string() }),
	)
	for (const protectedValue of [
		{ path: '/m', token: 'keep' },
		{ path: '/m', unknown: 'keep' },
	]) {
		const saved = { entry: protectedValue, rows: [false, protectedValue], title: 'before' }
		expect(
			buildEditableConfigPatch(fields, { entry: false, rows: [], title: 'after' }, saved),
		).toEqual({ set: { title: 'after' } })
		expect(editableConfigPaths(fields, saved)).toEqual([['title']])
	}
	const editable = { entry: false, rows: [false, { path: '/m' }] }
	expect(buildEditableConfigPatch(fields, { entry: { path: '/new' }, rows: [] }, editable)).toEqual(
		{ set: { entry: { path: '/new' }, rows: [] } },
	)
})

it('moves an inactive union draft with its array row', async () => {
	const item = v.pipe(
		v.variant('type', [
			v.object({ type: v.literal('file'), path: v.string() }),
			v.object({ type: v.literal('queue'), topic: v.string() }),
		]),
		unionMeta({ control: 'radio' }),
	)
	await mount(
		{
			rows: [
				{ type: 'file', path: 'first' },
				{ type: 'file', path: 'second' },
			],
		},
		extractFormFields(v.object({ rows: v.array(item) })),
	)
	const select = (index: number) =>
		act(async () =>
			container.querySelectorAll<HTMLInputElement>('input[type="radio"]')[index]!.click(),
		)
	await edit('rows[0].path', 'first draft')
	await select(1)
	await edit('rows[0].topic', 'queue draft')
	await clickButton('下移', 0)
	expect(input('rows[1].topic').value).toBe('queue draft')
	await select(2)
	expect(input('rows[1].path').value).toBe('first draft')
	expect(input('rows[0].path').value).toBe('second')
})

it('preserves null collection seeds and uses only raw numeric input constraints', async () => {
	const format = { style: 'unit', unit: 'liter', minimumFractionDigits: 2 } as const
	const schema = v.object({
		ports: v.pipe(v.array(v.nullable(v.number())), arrayMeta({ defaultItem: null })),
		multiplier: v.pipe(
			v.number(),
			v.transform((n) => n * 10),
			v.minValue(10),
			numberMeta({ format }),
		),
	})
	const submitted = await mount({ ports: [] }, extractFormFields(schema))
	await clickButton('添加')
	await edit('multiplier', '1')
	await act(async () =>
		input('multiplier').dispatchEvent(new FocusEvent('focusout', { bubbles: true })),
	)
	expect(input('multiplier').value).toBe('1')
	expect(container.textContent).toContain(new Intl.NumberFormat(undefined, format).format(1))
	await clickButton('Save')
	expect(submitted).toHaveBeenCalledWith({ multiplier: 1, ports: [null] })
	expect(v.parse(schema, submitted.mock.lastCall![0])).toEqual({ multiplier: 10, ports: [null] })
})

it('keeps, replaces, and clears an inherited variant credential with a sparse patch', async () => {
	const token = Object.defineProperty(v.string(), Symbol.for('@pluxel/core/secret'), {
		value: true,
	})
	const fields = extractFormFields(
		v.object({
			providers: v.record(
				v.string(),
				v.variant('kind', [
					v.object({ kind: v.literal('local') }),
					v.object({ kind: v.literal('remote'), token: v.optional(token) }),
				]),
			),
		}),
	)
	const effectiveInput = { providers: { ops: { kind: 'remote' } } }
	await mount({}, fields, undefined, undefined, undefined, {
		writable: true,
		effectiveInput,
		secrets: [{ path: ['providers', 'ops', 'token'], source: 'saved', readonly: false }],
	})
	const password = container.querySelector<HTMLInputElement>('input[type="password"]')!
	expect(password.value).toBe('')
	const patch = () => buildEditableConfigPatch(fields, ctx.form.state.values, {}, effectiveInput)
	expect(patch()).toEqual({})
	await editElement(password, 'replacement')
	expect(patch()).toEqual({ set: { providers: { ops: { token: 'replacement' } } } })
	await editElement(password, '')
	expect(patch()).toEqual({})
	await clickButton('清除')
	expect(patch()).toEqual({ remove: [['providers', 'ops', 'token']] })
	await clickButton('撤销')
	expect(patch()).toEqual({})
})
