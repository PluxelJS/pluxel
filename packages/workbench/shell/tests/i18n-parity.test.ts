import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

type MessageEntry = string | readonly unknown[] | { readonly [key: string]: MessageEntry }

function flattenMessages(
	node: Record<string, MessageEntry>,
	prefix = '',
): Map<string, string | readonly unknown[]> {
	const out = new Map<string, string | readonly unknown[]>()
	for (const [key, value] of Object.entries(node)) {
		if (key === '$schema') continue
		const fullKey = prefix ? `${prefix}.${key}` : key
		if (typeof value === 'string' || Array.isArray(value)) {
			out.set(fullKey, value)
		} else if (value && typeof value === 'object') {
			for (const [k, v] of flattenMessages(value as Record<string, MessageEntry>, fullKey)) {
				out.set(k, v)
			}
		}
	}
	return out
}

function extractPlaceholders(entry: string | readonly unknown[]): string[] {
	const text = typeof entry === 'string' ? entry : JSON.stringify(entry)
	const matches = new Set<string>()
	for (const match of text.matchAll(/\{([a-zA-Z0-9_]+)\}/g)) {
		if (match[1]) matches.add(match[1])
	}
	return [...matches].sort()
}

describe('workbench i18n message parity', () => {
	const zhUrl = new URL('../../messages/zh-CN.json', import.meta.url)
	const enUrl = new URL('../../messages/en.json', import.meta.url)
	const zh = flattenMessages(JSON.parse(readFileSync(fileURLToPath(zhUrl), 'utf8')))
	const en = flattenMessages(JSON.parse(readFileSync(fileURLToPath(enUrl), 'utf8')))

	it('keeps zh-CN and en message keys identical with non-empty values', () => {
		const missingInEn = [...zh.keys()].filter((k) => !en.has(k))
		const missingInZh = [...en.keys()].filter((k) => !zh.has(k))
		expect(missingInEn).toEqual([])
		expect(missingInZh).toEqual([])

		const emptyZh = [...zh.entries()]
			.filter(([, value]) => typeof value === 'string' && value.trim().length === 0)
			.map(([key]) => key)
		const emptyEn = [...en.entries()]
			.filter(([, value]) => typeof value === 'string' && value.trim().length === 0)
			.map(([key]) => key)
		expect(emptyZh).toEqual([])
		expect(emptyEn).toEqual([])
	})

	it('keeps interpolation placeholders consistent between zh-CN and en', () => {
		for (const [key, zhValue] of zh.entries()) {
			const enValue = en.get(key)
			if (!enValue) continue
			expect(extractPlaceholders(enValue), `placeholder mismatch for ${key}`).toEqual(
				extractPlaceholders(zhValue),
			)
		}
	})

	it('does not leave hardcoded CJK strings in localized content & shortcut modules', () => {
		const auditedFiles = [
			'../src/app/workbench/WorkbenchContentRenderer.tsx',
			'../src/app/workbench/WorkbenchContentSlots.tsx',
			'../src/app/workbench/shortcuts.ts',
		]
		for (const relativePath of auditedFiles) {
			const content = readFileSync(fileURLToPath(new URL(relativePath, import.meta.url)), 'utf8')
			// Strip block and line comments so code comments do not trip the UI literal check.
			const stripped = content
				.replaceAll(/\/\*[\s\S]*?\*\//g, '')
				.replaceAll(/(^|[^:])\/\/.*$/gm, '$1')
			expect(stripped, `hardcoded CJK literal found in ${relativePath}`).not.toMatch(
				/[\u4e00-\u9fff]/,
			)
		}
	})
})
