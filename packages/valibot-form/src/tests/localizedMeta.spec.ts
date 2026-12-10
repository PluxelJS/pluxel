import { describe, expect, it } from 'vitest'
import * as v from 'valibot'
import {
	extractFormFields,
	extractSchemaMeta,
	formMeta,
	parseFormFields,
	picklistMeta,
	stringMeta,
} from '../core'

describe('localized form metadata', () => {
	const FormSchema = v.pipe(
		v.object({
			name: v.pipe(
				v.string(),
				formMeta({
					title: { 'zh-CN': '流水线名称', en: 'Pipeline Name' },
					description: (locale) => (locale.startsWith('zh') ? '标识流水线' : 'Identifies pipeline'),
				}),
				stringMeta({
					placeholder: { 'zh-CN': '输入名称', en: 'Enter name' },
				}),
			),
			mode: v.pipe(
				v.picklist(['fast', 'safe']),
				formMeta({ title: { zh: '模式', en: 'Mode' } }),
				picklistMeta({
					labels: {
						fast: { 'zh-CN': '快速', en: 'Fast' },
						safe: (locale) => (locale.startsWith('zh') ? '安全' : 'Safe'),
					},
				}),
			),
		}),
		formMeta({
			title: { 'zh-CN': '本地缓存', en: 'Local Cache' },
			description: { 'zh-CN': '缓存设置', en: 'Cache settings' },
		}),
	)

	it('resolves root schema metadata and nested field metadata for requested locale', () => {
		expect(extractSchemaMeta(FormSchema, { locale: 'zh-CN' })).toEqual({
			title: '本地缓存',
			description: '缓存设置',
		})
		expect(extractSchemaMeta(FormSchema, { locale: 'en' })).toEqual({
			title: 'Local Cache',
			description: 'Cache settings',
		})

		const zhFields = extractFormFields(FormSchema, { locale: 'zh-CN' })
		const enFields = extractFormFields(FormSchema, { locale: 'en-US' })

		expect(zhFields[0]).toMatchObject({
			meta: { label: '流水线名称', description: '标识流水线' },
			placeholder: '输入名称',
		})
		expect(zhFields[1]).toMatchObject({
			meta: { label: '模式' },
			labels: { fast: '快速', safe: '安全' },
		})

		expect(enFields[0]).toMatchObject({
			meta: { label: 'Pipeline Name', description: 'Identifies pipeline' },
			placeholder: 'Enter name',
		})
		expect(enFields[1]).toMatchObject({
			meta: { label: 'Mode' },
			labels: { fast: 'Fast', safe: 'Safe' },
		})

		// Portable wire validation still passes with pure strings only.
		expect(() => parseFormFields(zhFields)).not.toThrow()
		expect(() => parseFormFields(enFields)).not.toThrow()
	})
})
