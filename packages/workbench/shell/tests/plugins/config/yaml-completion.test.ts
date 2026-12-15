import { CompletionContext } from '@codemirror/autocomplete'
import { EditorState } from '@codemirror/state'
import { describe, expect, it } from 'vitest'
import { extractFormFields, formMeta, picklistMeta } from 'valibot-form'
import * as v from 'valibot'
import {
	buildYamlSchemaTree,
	completeYamlFromSchema,
} from '../../../src/app/plugins/config/yamlCompletion'
import type { PluginConfigSection } from '../../../src/app/plugins/config/usePluginConfig'

describe('Schema-driven YAML completion', () => {
	const sections: PluginConfigSection[] = [
		{
			path: [],
			fieldName: 'config',
			title: 'General',
			fields: extractFormFields(
				v.object({
					mode: v.pipe(
						v.picklist(['realtime', 'batch']),
						formMeta({ title: 'Dispatch Mode', description: 'Execution strategy' }),
						picklistMeta({ labels: { realtime: 'Real-time', batch: 'Batch' } }),
					),
					enabled: v.boolean(),
				}),
			),
		},
		{
			path: ['cache'],
			fieldName: 'config',
			title: 'Local Cache',
			description: 'Cache settings',
			fields: extractFormFields(
				v.object({
					ttlSeconds: v.pipe(v.number(), v.minValue(1), formMeta({ title: 'TTL' })),
				}),
			),
		},
	]

	const root = buildYamlSchemaTree(sections)

	function query(doc: string, pos = doc.length, explicit = true) {
		const state = EditorState.create({ doc })
		return completeYamlFromSchema(root, new CompletionContext(state, pos, explicit))
	}

	it('suggests top-level fields and Part namespaces while excluding already present keys', () => {
		const result = query('enabled: true\n')
		const labels = result?.options.map((item) => item.label) ?? []
		expect(labels).toContain('mode')
		expect(labels).toContain('cache')
		expect(labels).not.toContain('enabled')
		const cacheItem = result?.options.find((item) => item.label === 'cache')
		expect(cacheItem?.detail).toBe('part')
		expect(cacheItem?.info).toContain('Local Cache')
	})

	it('suggests nested Part fields based on YAML indentation', () => {
		const result = query('cache:\n  t')
		expect(result?.options.map((item) => item.label)).toEqual(['ttlSeconds'])
	})

	it('suggests enum values with localized labels and boolean literals in value position', () => {
		const enumResult = query('mode: ')
		expect(enumResult?.options).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ label: 'realtime', detail: 'Real-time' }),
				expect.objectContaining({ label: 'batch', detail: 'Batch' }),
			]),
		)

		const boolResult = query('enabled: ')
		expect(boolResult?.options.map((item) => item.label)).toEqual(['true', 'false'])
	})

	it('suggests Pluxel custom YAML tags when typing !', () => {
		const tagResult = query('quota: !b')
		expect(tagResult?.options.some((item) => item.label === '!bigint')).toBe(true)
	})
})
