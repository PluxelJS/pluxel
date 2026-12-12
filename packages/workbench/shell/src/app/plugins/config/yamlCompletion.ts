import {
	autocompletion,
	type Completion,
	type CompletionContext,
	type CompletionResult,
} from '@codemirror/autocomplete'
import type { Extension } from '@codemirror/state'
import { hoverTooltip, type Tooltip } from '@codemirror/view'
import type { FieldNode } from 'valibot-form'
import type { PluginConfigSection } from './usePluginConfig'

type SchemaEntry = {
	name: string
	path: readonly string[]
	kind: FieldNode['kind'] | 'part'
	title?: string
	description?: string
	field?: FieldNode
	children: Map<string, SchemaEntry>
}

const PLUXEL_TAG_COMPLETIONS: readonly Completion[] = [
	{
		label: '!!timestamp',
		type: 'keyword',
		detail: 'Date',
		info: 'UTC ISO-8601 timestamp (e.g. !!timestamp 2026-12-01T09:00:00.000Z)',
		apply: '!!timestamp 2026-12-01T09:00:00.000Z',
	},
	{
		label: '!bigint',
		type: 'keyword',
		detail: 'bigint',
		info: 'Arbitrary-precision integer (e.g. !bigint 9007199254740993)',
		apply: '!bigint ',
	},
	{
		label: '!undefined',
		type: 'keyword',
		detail: 'undefined',
		info: 'Explicitly preserve key as undefined without inheriting',
		apply: "!undefined ''",
	},
	{
		label: '!!omap',
		type: 'keyword',
		detail: 'Map',
		info: 'Ordered single-pair mapping sequence for typed Map keys',
		apply: '!!omap\n  - ',
	},
	{
		label: '!!set',
		type: 'keyword',
		detail: 'Set',
		info: 'Ordered YAML set (mapping with null values)',
		apply: '!!set\n  ',
	},
	{
		label: '!!binary',
		type: 'keyword',
		detail: 'Uint8Array',
		info: 'Base64-encoded binary payload',
		apply: '!!binary ',
	},
]

function makeRoot(): SchemaEntry {
	return { name: '', path: [], kind: 'part', children: new Map() }
}

function insertFields(parent: SchemaEntry, fields: readonly FieldNode[]): void {
	for (const field of fields) {
		const name = field.name
		if (!name) continue
		const existing = parent.children.get(name)
		const entry: SchemaEntry = existing ?? {
			name,
			path: [...parent.path, name],
			kind: field.kind,
			title: field.meta.label,
			description: field.meta.description,
			field,
			children: new Map(),
		}
		entry.kind = field.kind
		entry.title = field.meta.label
		entry.description = field.meta.description
		entry.field = field
		parent.children.set(name, entry)
		if (field.kind === 'object') {
			insertFields(entry, field.fields)
		}
	}
}

export function buildYamlSchemaTree(sections: readonly PluginConfigSection[]): SchemaEntry {
	const root = makeRoot()
	for (const section of sections) {
		let current = root
		for (let i = 0; i < section.path.length; i++) {
			const segment = section.path[i]!
			let child = current.children.get(segment)
			if (!child) {
				child = {
					name: segment,
					path: section.path.slice(0, i + 1),
					kind: 'part',
					children: new Map(),
				}
				current.children.set(segment, child)
			}
			current = child
		}
		if (section.title) current.title = section.title
		if (section.description) current.description = section.description
		insertFields(current, section.fields)
	}
	return root
}

function lookupPath(root: SchemaEntry, path: readonly string[]): SchemaEntry | undefined {
	let current: SchemaEntry | undefined = root
	for (const segment of path) {
		current = current.children.get(segment)
		if (!current) return undefined
	}
	return current
}

const KEY_LINE_RE = /^(\s*)(?:-\s+)?([A-Za-z0-9_$-]+)\s*:(.*)$/

function countIndent(line: string): number {
	let spaces = 0
	for (let i = 0; i < line.length; i++) {
		const ch = line[i]
		if (ch === ' ') spaces += 1
		else if (ch === '\t') spaces += 2
		else break
	}
	return spaces
}

function resolveParentPathAtLine(
	lines: readonly string[],
	lineIndex: number,
	targetIndent: number,
): string[] {
	const path: string[] = []
	let indentCeiling = targetIndent
	for (let i = lineIndex - 1; i >= 0; i--) {
		const raw = lines[i]!
		const trimmed = raw.trim()
		if (!trimmed || trimmed.startsWith('#')) continue
		const indent = countIndent(raw)
		if (indent < indentCeiling) {
			const match = KEY_LINE_RE.exec(raw)
			if (match) {
				path.unshift(match[2]!)
				indentCeiling = indent
				if (indent === 0) break
			}
		}
	}
	return path
}

function collectSiblingKeys(
	lines: readonly string[],
	lineIndex: number,
	targetIndent: number,
): Set<string> {
	const siblings = new Set<string>()
	const scan = (start: number, step: -1 | 1) => {
		for (let i = start; i >= 0 && i < lines.length; i += step) {
			const raw = lines[i]!
			const trimmed = raw.trim()
			if (!trimmed || trimmed.startsWith('#')) continue
			const indent = countIndent(raw)
			if (indent < targetIndent) break
			if (indent === targetIndent) {
				const match = KEY_LINE_RE.exec(raw)
				if (match) siblings.add(match[2]!)
			}
		}
	}
	scan(lineIndex - 1, -1)
	scan(lineIndex + 1, 1)
	return siblings
}

function formatEntryDetail(entry: SchemaEntry): string {
	if (entry.kind === 'part') return 'part'
	const field = entry.field
	if (!field) return entry.kind
	if (field.kind === 'picklist' && field.options?.length) {
		return field.options.slice(0, 4).join(' | ')
	}
	if (field.kind === 'number') {
		const range = [
			field.min !== undefined ? `>=${field.min}` : '',
			field.max !== undefined ? `<=${field.max}` : '',
		]
			.filter(Boolean)
			.join(', ')
		return range
			? `${field.integer ? 'int' : 'number'} (${range})`
			: field.integer
				? 'int'
				: 'number'
	}
	return field.kind
}

function formatEntryInfo(entry: SchemaEntry): string | undefined {
	const parts = [
		entry.title && entry.title !== entry.name ? entry.title : '',
		entry.description ?? '',
	].filter(Boolean)
	return parts.length > 0 ? parts.join(' — ') : undefined
}

export function completeYamlFromSchema(
	root: SchemaEntry,
	context: CompletionContext,
): CompletionResult | null {
	const line = context.state.doc.lineAt(context.pos)
	const textBefore = line.text.slice(0, context.pos - line.from)
	const lines = context.state.doc.toString().split('\n')
	const lineIndex = line.number - 1

	// Tag completion anywhere in value position when typing "!"
	const tagMatch = textBefore.match(/!+[a-z]*$/i)
	if (tagMatch) {
		return {
			from: context.pos - tagMatch[0].length,
			options: [...PLUXEL_TAG_COMPLETIONS],
			validFor: /^!*[a-z]*$/i,
		}
	}

	// Value position: "  key: <cursor>"
	const colonIndex = textBefore.indexOf(':')
	if (colonIndex !== -1) {
		const keyMatch = KEY_LINE_RE.exec(textBefore)
		if (!keyMatch) return null
		const keyIndent = countIndent(line.text)
		const keyName = keyMatch[2]!
		const parentPath = resolveParentPathAtLine(lines, lineIndex, keyIndent)
		const entry = lookupPath(root, [...parentPath, keyName])
		if (!entry?.field) return null

		const afterColon = textBefore.slice(colonIndex + 1)
		const valueMatch = afterColon.match(/^\s*([A-Za-z0-9_.-]*)$/)
		if (!valueMatch) return null
		const prefix = valueMatch[1] ?? ''
		const from = context.pos - prefix.length

		if (entry.field.kind === 'boolean') {
			return {
				from,
				options: [
					{ label: 'true', type: 'keyword' },
					{ label: 'false', type: 'keyword' },
				],
				validFor: /^[a-z]*$/i,
			}
		}
		if (entry.field.kind === 'picklist' && entry.field.options?.length) {
			const labels = entry.field.labels
			const entriesByVal = new Map(entry.field.entries?.map((e) => [String(e.value), e]))
			return {
				from,
				options: entry.field.options.map((option) => {
					const key = String(option)
					const detail = entriesByVal.get(key)?.label ?? labels?.[option]
					const info = entriesByVal.get(key)?.description
					const item: Completion = {
						label: key,
						type: 'enum',
					}
					if (detail) item.detail = detail
					if (info) item.info = info
					return item
				}),
				validFor: /^[A-Za-z0-9_.-]*$/,
			}
		}
		return null
	}

	// Key position: "  <partialKey>"
	const keyPrefixMatch = textBefore.match(/^(\s*)([A-Za-z0-9_$-]*)$/)
	if (!keyPrefixMatch) return null
	const indent = countIndent(keyPrefixMatch[1]!)
	const prefix = keyPrefixMatch[2]!
	if (!context.explicit && prefix.length === 0) return null

	const parentPath = resolveParentPathAtLine(lines, lineIndex, indent)
	const container = lookupPath(root, parentPath)
	if (!container || container.children.size === 0) return null

	const existingSiblings = collectSiblingKeys(lines, lineIndex, indent)
	const indentStr = ' '.repeat(indent)
	const options: Completion[] = []

	for (const child of container.children.values()) {
		if (existingSiblings.has(child.name)) continue
		const isBranch = child.kind === 'part' || child.kind === 'object'
		const isArray = child.kind === 'array'
		const isRecord = child.kind === 'record'
		const info = formatEntryInfo(child)
		options.push({
			label: child.name,
			type: isBranch ? 'namespace' : 'property',
			detail: formatEntryDetail(child),
			...(info ? { info } : {}),
			apply:
				isBranch || isRecord
					? `${child.name}:\n${indentStr}  `
					: isArray
						? `${child.name}:\n${indentStr}  - `
						: `${child.name}: `,
		})
	}

	if (options.length === 0) return null
	return {
		from: context.pos - prefix.length,
		options,
		validFor: /^[A-Za-z0-9_$-]*$/,
	}
}

export function createYamlSchemaExtensions(sections: readonly PluginConfigSection[]): Extension[] {
	if (sections.length === 0) return []
	const root = buildYamlSchemaTree(sections)

	const completionExt = autocompletion({
		override: [(context) => completeYamlFromSchema(root, context)],
		activateOnTyping: true,
		icons: false,
	})

	const hoverExt = hoverTooltip((view, pos): Tooltip | null => {
		const line = view.state.doc.lineAt(pos)
		const match = KEY_LINE_RE.exec(line.text)
		if (!match) return null
		const keyStart = line.from + line.text.indexOf(match[2]!)
		const keyEnd = keyStart + match[2]!.length
		if (pos < keyStart || pos > keyEnd) return null

		const lines = view.state.doc.toString().split('\n')
		const indent = countIndent(line.text)
		const parentPath = resolveParentPathAtLine(lines, line.number - 1, indent)
		const entry = lookupPath(root, [...parentPath, match[2]!])
		if (!entry) return null

		return {
			pos: keyStart,
			end: keyEnd,
			above: true,
			create() {
				const dom = document.createElement('div')
				dom.className = 'plx-yamlEditor__hoverCard'

				const header = document.createElement('div')
				header.className = 'plx-yamlEditor__hoverHeader'
				const title = document.createElement('strong')
				title.textContent = entry.title ?? entry.name
				header.appendChild(title)

				const typeTag = document.createElement('span')
				typeTag.className = 'plx-yamlEditor__hoverType'
				typeTag.textContent = formatEntryDetail(entry)
				header.appendChild(typeTag)
				dom.appendChild(header)

				const pathEl = document.createElement('div')
				pathEl.className = 'plx-yamlEditor__hoverPath'
				pathEl.textContent = entry.path.join('.')
				dom.appendChild(pathEl)

				if (entry.description) {
					const desc = document.createElement('div')
					desc.className = 'plx-yamlEditor__hoverDesc'
					desc.textContent = entry.description
					dom.appendChild(desc)
				}

				return { dom }
			},
		}
	})

	return [completionExt, hoverExt]
}
