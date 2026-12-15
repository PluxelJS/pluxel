import { MantineProvider } from '@mantine/core'
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as v from 'valibot'
import { formMeta, numberMeta, objectMeta, unionMeta } from '../core'
import { extractFormFields, type FieldNode } from '../core/fields'
import {
	AutoForm,
	prepareEditableConfigFields,
	resolveAutoFormTexts,
	type SecretFieldOptions,
} from '../web'

const SECRET_MARKER = Symbol.for('@pluxel/core/secret')

function markSecret<S extends v.GenericSchema>(schema: S): S {
	return Object.defineProperty(schema, SECRET_MARKER, { value: true })
}

let container: HTMLDivElement
let root: Root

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
})

function setInputValue(input: HTMLInputElement, value: string): void {
	const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
	setter.call(input, value)
	input.dispatchEvent(new Event('input', { bubbles: true }))
}

function collectFiles(dir: string, out: string[] = []): string[] {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const next = join(dir, entry.name)
		if (entry.isDirectory()) collectFiles(next, out)
		else if (/\.(?:ts|tsx)$/.test(entry.name)) out.push(next)
	}
	return out
}

describe('valibot-form i18n', () => {
	it('provides full key parity between zh-CN and en built-in catalogs and merges overrides', () => {
		const zh = resolveAutoFormTexts('zh-CN')
		const en = resolveAutoFormTexts('en')
		const enUS = resolveAutoFormTexts('en-US')
		const fallback = resolveAutoFormTexts()

		expect(fallback).toBe(zh)
		expect(enUS).toBe(en)
		expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort())

		const sectionKeys = (value: unknown) =>
			typeof value === 'object' && value !== null ? Object.keys(value).sort() : []
		for (const section of Object.keys(zh) as Array<keyof typeof zh>) {
			expect(sectionKeys(en[section])).toEqual(sectionKeys(zh[section]))
		}

		const overridden = resolveAutoFormTexts('en', {
			actions: { remove: 'Delete row' },
			secret: { unset: 'Empty' },
		})
		expect(overridden.actions.remove).toBe('Delete row')
		expect(overridden.actions.add).toBe(en.actions.add)
		expect(overridden.secret.unset).toBe('Empty')
		expect(overridden.secret.saved).toBe(en.secret.saved)
	})

	it('renders English UI strings, secret controls, lock reasons, and LocalizedText when locale="en"', async () => {
		const schema = v.object({
			title: v.pipe(
				v.nullable(v.string()),
				formMeta({
					title: { en: 'Display title', 'zh-CN': '显示标题' },
					hint: { en: 'Shown in header', 'zh-CN': '显示在页眉' },
				}),
			),
			rate: v.pipe(
				v.number(),
				formMeta({ title: 'Rate' }),
				numberMeta({ format: { style: 'percent' } }),
			),
			servers: v.pipe(v.array(v.string()), formMeta({ title: 'Servers' })),
			headers: v.pipe(v.record(v.string(), v.string()), formMeta({ title: 'Headers' })),
			nested: v.pipe(
				v.object({ host: v.string() }),
				formMeta({ title: 'Nested' }),
				objectMeta({ collapsible: true, collapsed: true }),
			),
			mode: v.pipe(
				v.union([
					v.object({ kind: v.literal('none') }),
					v.object({ kind: v.literal('custom'), value: v.string() }),
				]),
				formMeta({ title: 'Mode' }),
				unionMeta({ discriminator: 'kind' }),
			),
			apiKey: v.optional(
				markSecret(v.pipe(v.string(), v.minLength(8), formMeta({ title: 'API Key' }))),
			),
		})

		const secretFields: SecretFieldOptions = {
			writable: true,
			secrets: [{ path: ['apiKey'], source: 'saved', readonly: false }],
		}

		await act(async () => {
			root.render(
				<MantineProvider>
					<AutoForm
						schema={schema}
						locale="en"
						secretFields={secretFields}
						formOptions={{
							defaultValues: {
								title: null,
								rate: 0.5,
								servers: ['a', 'b'],
								headers: { a: '1', b: '2' },
								nested: { host: 'localhost' },
								mode: { kind: 'none' },
							},
						}}
					>
						<AutoForm.Fields />
					</AutoForm>
				</MantineProvider>,
			)
		})

		expect(container.textContent).toContain('Display title')
		expect(container.textContent).not.toContain('显示标题')
		expect(container.textContent).toContain('Current value is null')
		expect(container.querySelector('button[aria-label="Field hint"]')).not.toBeNull()
		expect(container.querySelector('button[aria-label="Move up"]')).not.toBeNull()
		expect(container.querySelector('button[aria-label="Move down"]')).not.toBeNull()
		expect(container.querySelector('button[aria-label="Remove"]')).not.toBeNull()
		expect(container.querySelector('button[aria-label="Add"]')).not.toBeNull()
		expect(container.querySelector('button[aria-label="Expand"]')).not.toBeNull()
		expect(container.querySelector('div[aria-label="New item"]')).not.toBeNull()
		expect(container.textContent).toContain('Actions')
		expect(container.textContent).toContain('No additional configuration required for this option')
		expect(container.textContent).toContain('Saved')
		expect(container.textContent).toContain('Clear')

		// Typing a short secret produces English validation feedback.
		const secretInput = container.querySelector<HTMLInputElement>('input[type="password"]')!
		await act(async () => {
			setInputValue(secretInput, 'short')
		})
		expect(container.textContent).toContain('Enter at least 8 characters.')

		// Clearing a saved secret displays English pending status and switches the action to Undo.
		const clearBtn = Array.from(container.querySelectorAll('button')).find(
			(button) => button.textContent === 'Clear',
		)!
		await act(async () => {
			clearBtn.click()
		})
		expect(container.textContent).toContain('Will clear on save')
		expect(container.textContent).toContain('Undo')
		const undoBtn = Array.from(container.querySelectorAll('button')).find(
			(button) => button.textContent === 'Undo',
		)!
		await act(async () => {
			undoBtn.click()
		})
		expect(container.textContent).toContain('Saved')
	})

	it('localizes prepareEditableConfigFields lock reasons and supports custom texts overrides', () => {
		const fields = extractFormFields(
			v.object({
				'a.b': v.string(),
				list: v.array(v.custom<string>(() => true)),
			}),
			{ locale: 'en' },
		)
		const lockedEn = prepareEditableConfigFields(fields, {}, { locale: 'en' })
		const lockedZh = prepareEditableConfigFields(fields, {}, { locale: 'zh-CN' })
		const lockedCustom = prepareEditableConfigFields(
			fields,
			{},
			{ locale: 'en', texts: { locks: { unsafePropertyName: 'Custom lock message' } } },
		)

		const find = (list: readonly FieldNode[], name: string) =>
			list.find((field) => field.name === name)

		expect(find(lockedEn, 'a.b')).toMatchObject({
			kind: 'unsupported',
			reason: 'This property name cannot be safely written by the config editor.',
		})
		expect(find(lockedEn, 'list')).toMatchObject({
			kind: 'unsupported',
			reason: 'This field contains non-editable items; existing values are preserved.',
		})
		expect(find(lockedZh, 'a.b')).toMatchObject({
			kind: 'unsupported',
			reason: '此属性名无法通过配置编辑器安全写入。',
		})
		expect(find(lockedCustom, 'a.b')).toMatchObject({
			kind: 'unsupported',
			reason: 'Custom lock message',
		})
	})

	it('keeps all web UI CJK strings centralized inside formTexts.tsx', () => {
		const webDir = join(import.meta.dirname, '../web')
		const cjkStringLiteral = /(['"`])(?:\\.|(?!\1)[^\\])*[\u4e00-\u9fff](?:\\.|(?!\1)[^\\])*\1/
		const cjkJsxText = />[^<>{}]*[\u4e00-\u9fff][^<>{}]*</
		const offenders: string[] = []

		for (const file of collectFiles(webDir)) {
			const rel = relative(webDir, file).replaceAll('\\', '/')
			if (rel === 'components/internal/formTexts.tsx') continue
			const content = readFileSync(file, 'utf8')
			const stripped = content.replaceAll(/\/\*[\s\S]*?\*\//g, '').replaceAll(/(^|\s)\/\/.*$/gm, '')
			if (cjkStringLiteral.test(stripped) || cjkJsxText.test(stripped)) {
				offenders.push(rel)
			}
		}

		expect(offenders).toEqual([])
	})
})
