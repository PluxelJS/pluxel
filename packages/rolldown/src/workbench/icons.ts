import { createRequire } from 'node:module'
import {
	parseWorkbenchIconGlyph,
	WORKBENCH_ICON_NAME_MAX_LENGTH,
	WORKBENCH_ICON_NAME_PATTERN,
	type WorkbenchIconGlyph,
	type WorkbenchIconPath,
} from '@pluxel/workbench/internal/transport'

type RawIconifyIcon = Readonly<{
	body: string
	width?: number
	height?: number
	left?: number
	top?: number
	hidden?: boolean
}>

type RawIconifyAlias = Readonly<{
	parent: string
	rotate?: number
	hFlip?: boolean
	vFlip?: boolean
}>

type RawIconifyCollection = Readonly<{
	prefix: string
	width?: number
	height?: number
	icons: Readonly<Record<string, RawIconifyIcon>>
	aliases?: Readonly<Record<string, RawIconifyAlias>>
}>

export type WorkbenchIconFailureReason = 'invalid_format' | 'filled_variant' | 'alias' | 'unknown'

export type WorkbenchIconResolution =
	| Readonly<{ ok: true; glyph: WorkbenchIconGlyph }>
	| Readonly<{
			ok: false
			reason: WorkbenchIconFailureReason
			canonical?: string
			suggestions: readonly string[]
			message: string
	  }>

type TablerOutlineIndex = Readonly<{
	defaultWidth: number
	defaultHeight: number
	canonical: ReadonlyMap<string, RawIconifyIcon>
	canonicalNames: readonly string[]
	aliases: ReadonlyMap<string, string>
	filledAliases: ReadonlyMap<string, string>
	glyphCache: Map<string, WorkbenchIconGlyph>
}>

let cachedIndex: TablerOutlineIndex | undefined

function loadTablerOutlineIndex(): TablerOutlineIndex {
	if (cachedIndex) return cachedIndex
	const require = createRequire(import.meta.url)
	const data = require('@iconify-json/tabler/icons.json') as RawIconifyCollection
	const defaultWidth = data.width ?? 24
	const defaultHeight = data.height ?? 24
	const canonical = new Map<string, RawIconifyIcon>()
	for (const [name, icon] of Object.entries(data.icons)) {
		if (icon.hidden || name.endsWith('-filled')) continue
		canonical.set(name, icon)
	}
	const canonicalNames = [...canonical.keys()].toSorted()
	const aliases = new Map<string, string>()
	const filledAliases = new Map<string, string>()
	for (const [alias, entry] of Object.entries(data.aliases ?? {})) {
		let target = entry.parent
		const seen = new Set<string>([alias])
		while (data.aliases?.[target] && !seen.has(target)) {
			seen.add(target)
			target = data.aliases[target]!.parent
		}
		if (canonical.has(target)) {
			aliases.set(alias, target)
		} else if (target.endsWith('-filled')) {
			filledAliases.set(alias, target)
		}
	}
	cachedIndex = Object.freeze({
		defaultWidth,
		defaultHeight,
		canonical,
		canonicalNames: Object.freeze(canonicalNames),
		aliases,
		filledAliases,
		glyphCache: new Map<string, WorkbenchIconGlyph>(),
	})
	return cachedIndex
}

export function listCanonicalWorkbenchIconNames(): readonly string[] {
	return loadTablerOutlineIndex().canonicalNames
}

export function resolveWorkbenchIconGlyph(name: string): WorkbenchIconResolution {
	const index = loadTablerOutlineIndex()
	if (
		typeof name !== 'string' ||
		name.length === 0 ||
		name.length > WORKBENCH_ICON_NAME_MAX_LENGTH ||
		!WORKBENCH_ICON_NAME_PATTERN.test(name)
	) {
		const normalized = typeof name === 'string' ? normalizeCandidate(name) : ''
		if (normalized && index.canonical.has(normalized)) {
			return Object.freeze({
				ok: false,
				reason: 'invalid_format',
				canonical: normalized,
				suggestions: Object.freeze([normalized]),
				message: `Icon ${JSON.stringify(name)} must be a canonical kebab-case Tabler outline icon name. Did you mean "${normalized}"?`,
			})
		}
		const suggestions = normalized ? suggestCanonicalIcons(normalized, index.canonicalNames) : []
		return Object.freeze({
			ok: false,
			reason: 'invalid_format',
			suggestions: Object.freeze(suggestions),
			message: `Icon ${JSON.stringify(name)} must be a canonical kebab-case Tabler outline icon name${formatSuggestions(suggestions)}`,
		})
	}

	if (name.endsWith('-filled')) {
		const outlineCandidate = name.slice(0, -'-filled'.length)
		if (index.canonical.has(outlineCandidate)) {
			return Object.freeze({
				ok: false,
				reason: 'filled_variant',
				canonical: outlineCandidate,
				suggestions: Object.freeze([outlineCandidate]),
				message: `Icon "${name}" is a filled variant; Workbench uses Tabler outline icons only. Use "${outlineCandidate}" instead.`,
			})
		}
		const aliasedOutline = index.aliases.get(outlineCandidate)
		if (aliasedOutline) {
			return Object.freeze({
				ok: false,
				reason: 'filled_variant',
				canonical: aliasedOutline,
				suggestions: Object.freeze([aliasedOutline]),
				message: `Icon "${name}" is a filled variant; Workbench uses Tabler outline icons only. Use "${aliasedOutline}" instead.`,
			})
		}
		const suggestions = suggestCanonicalIcons(outlineCandidate, index.canonicalNames)
		return Object.freeze({
			ok: false,
			reason: 'filled_variant',
			suggestions: Object.freeze(suggestions),
			message: `Icon "${name}" is a filled variant; Workbench uses Tabler outline icons only${formatSuggestions(suggestions)}`,
		})
	}

	const raw = index.canonical.get(name)
	if (raw) {
		let glyph = index.glyphCache.get(name)
		if (!glyph) {
			glyph = compileTablerOutlineGlyph(name, raw, index.defaultWidth, index.defaultHeight)
			index.glyphCache.set(name, glyph)
		}
		return Object.freeze({ ok: true, glyph })
	}

	const aliasTarget = index.aliases.get(name)
	if (aliasTarget) {
		return Object.freeze({
			ok: false,
			reason: 'alias',
			canonical: aliasTarget,
			suggestions: Object.freeze([aliasTarget]),
			message: `Icon "${name}" is a Tabler alias for "${aliasTarget}". Use the canonical icon name "${aliasTarget}".`,
		})
	}

	const filledAliasTarget = index.filledAliases.get(name)
	if (filledAliasTarget) {
		const outlineCandidate = filledAliasTarget.slice(0, -'-filled'.length)
		const canonical = index.canonical.has(outlineCandidate) ? outlineCandidate : undefined
		const suggestions = canonical
			? [canonical]
			: suggestCanonicalIcons(outlineCandidate, index.canonicalNames)
		return Object.freeze({
			ok: false,
			reason: 'filled_variant',
			...(canonical ? { canonical } : {}),
			suggestions: Object.freeze(suggestions),
			message: canonical
				? `Icon "${name}" resolves to filled variant "${filledAliasTarget}"; Workbench uses Tabler outline icons only. Use "${canonical}" instead.`
				: `Icon "${name}" resolves to filled variant "${filledAliasTarget}"; Workbench uses Tabler outline icons only${formatSuggestions(suggestions)}`,
		})
	}

	const suggestions = suggestCanonicalIcons(name, index.canonicalNames)
	return Object.freeze({
		ok: false,
		reason: 'unknown',
		suggestions: Object.freeze(suggestions),
		message: `Unknown Tabler outline icon "${name}"${formatSuggestions(suggestions)}`,
	})
}

export function assertWorkbenchIconGlyph(name: string): WorkbenchIconGlyph {
	const resolved = resolveWorkbenchIconGlyph(name)
	if (resolved.ok === false) {
		throw new TypeError(`[workbench] ${resolved.message}`)
	}
	return resolved.glyph
}

const DEFS_BLOCK_RE = /<defs>([\s\S]*?)<\/defs>/g
const TAG_RE = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)([^>]*?)(\/?)\s*>/g
const ATTR_RE = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*"([^"]*)"/g

function compileTablerOutlineGlyph(
	name: string,
	raw: RawIconifyIcon,
	defaultWidth: number,
	defaultHeight: number,
): WorkbenchIconGlyph {
	const defsPaths = new Map<string, WorkbenchIconPath>()
	const bodyWithoutDefs = raw.body.replaceAll(DEFS_BLOCK_RE, (_match, inner: string) => {
		for (const token of parseTags(name, inner)) {
			if (token.closing) continue
			if (token.tag !== 'path') {
				throw new TypeError(
					`[workbench] Tabler icon "${name}" contains unsupported <defs> tag <${token.tag}>`,
				)
			}
			const id = token.attrs.get('id')
			if (!id) {
				throw new TypeError(`[workbench] Tabler icon "${name}" <defs><path> is missing id`)
			}
			defsPaths.set(id, extractIconPath(name, token.attrs, {}))
		}
		return ''
	})

	type GroupState = Readonly<{
		fill?: 'currentColor'
		stroke?: 'none'
		opacity?: number
	}>
	const groupStack: GroupState[] = [{}]
	const paths: WorkbenchIconPath[] = []

	for (const token of parseTags(name, bodyWithoutDefs)) {
		const inherited = groupStack[groupStack.length - 1]!
		if (token.closing) {
			if (token.tag === 'g') {
				if (groupStack.length <= 1) {
					throw new TypeError(`[workbench] Tabler icon "${name}" has unmatched </g>`)
				}
				groupStack.pop()
				continue
			}
			if (token.tag === 'path' || token.tag === 'use') continue
			throw new TypeError(
				`[workbench] Tabler icon "${name}" contains unsupported closing tag </${token.tag}>`,
			)
		}

		if (token.tag === 'g') {
			const nextState = extractGroupState(name, token.attrs, inherited)
			if (!token.selfClosing) groupStack.push(nextState)
			continue
		}

		if (token.tag === 'path') {
			paths.push(extractIconPath(name, token.attrs, inherited))
			continue
		}

		if (token.tag === 'use') {
			const href = token.attrs.get('href') ?? token.attrs.get('xlink:href')
			if (!href || !href.startsWith('#')) {
				throw new TypeError(
					`[workbench] Tabler icon "${name}" <use> must reference a local #id in <defs>`,
				)
			}
			for (const attr of token.attrs.keys()) {
				if (attr !== 'href' && attr !== 'xlink:href') {
					throw new TypeError(
						`[workbench] Tabler icon "${name}" <use> has unsupported attribute "${attr}"`,
					)
				}
			}
			const ref = defsPaths.get(href.slice(1))
			if (!ref) {
				throw new TypeError(
					`[workbench] Tabler icon "${name}" <use href="${href}"> references missing <defs> path`,
				)
			}
			paths.push(mergeInheritedStyle(ref, inherited))
			continue
		}

		throw new TypeError(
			`[workbench] Tabler icon "${name}" contains unsupported SVG tag <${token.tag}>`,
		)
	}

	const left = raw.left ?? 0
	const top = raw.top ?? 0
	const width = raw.width ?? defaultWidth
	const height = raw.height ?? defaultHeight
	if (left !== 0 || top !== 0 || width !== 24 || height !== 24) {
		throw new TypeError(
			`[workbench] Tabler icon "${name}" must use a 24x24 viewBox (got ${left} ${top} ${width} ${height})`,
		)
	}

	return parseWorkbenchIconGlyph({ paths }, `Tabler icon "${name}"`)
}

function parseTags(
	name: string,
	markup: string,
): Array<{
	tag: string
	closing: boolean
	selfClosing: boolean
	attrs: Map<string, string>
}> {
	const tokens: Array<{
		tag: string
		closing: boolean
		selfClosing: boolean
		attrs: Map<string, string>
	}> = []
	let lastIndex = 0
	TAG_RE.lastIndex = 0
	for (;;) {
		const match = TAG_RE.exec(markup)
		if (!match) break
		if (markup.slice(lastIndex, match.index).trim().length > 0) {
			throw new TypeError(`[workbench] Tabler icon "${name}" contains unexpected text content`)
		}
		lastIndex = TAG_RE.lastIndex
		const attrs = new Map<string, string>()
		const rawAttrs = match[3] ?? ''
		ATTR_RE.lastIndex = 0
		for (;;) {
			const attrMatch = ATTR_RE.exec(rawAttrs)
			if (!attrMatch) break
			attrs.set(attrMatch[1]!, attrMatch[2]!)
		}
		tokens.push({
			closing: match[1] === '/',
			tag: match[2]!,
			selfClosing: match[4] === '/',
			attrs,
		})
	}
	if (markup.slice(lastIndex).trim().length > 0) {
		throw new TypeError(`[workbench] Tabler icon "${name}" contains trailing text content`)
	}
	return tokens
}

function extractGroupState(
	name: string,
	attrs: Map<string, string>,
	inherited: Readonly<{ fill?: 'currentColor'; stroke?: 'none'; opacity?: number }>,
): Readonly<{ fill?: 'currentColor'; stroke?: 'none'; opacity?: number }> {
	let fill = inherited.fill
	let stroke = inherited.stroke
	let opacity = inherited.opacity
	for (const [key, value] of attrs) {
		if (isDefaultStrokeAttr(key, value)) continue
		if (key === 'fill' && value === 'currentColor') {
			fill = 'currentColor'
			continue
		}
		if (key === 'stroke' && value === 'none') {
			stroke = 'none'
			continue
		}
		if (key === 'opacity') {
			opacity = parseOpacity(name, value)
			continue
		}
		throw new TypeError(
			`[workbench] Tabler icon "${name}" <g> has unsupported attribute ${key}="${value}"`,
		)
	}
	return { fill, stroke, opacity }
}

function extractIconPath(
	name: string,
	attrs: Map<string, string>,
	inherited: Readonly<{ fill?: 'currentColor'; stroke?: 'none'; opacity?: number }>,
): WorkbenchIconPath {
	const d = attrs.get('d')
	if (!d) {
		throw new TypeError(`[workbench] Tabler icon "${name}" <path> is missing d attribute`)
	}
	let fill = inherited.fill
	let stroke = inherited.stroke
	let opacity = inherited.opacity
	for (const [key, value] of attrs) {
		if (key === 'd' || key === 'id' || isDefaultStrokeAttr(key, value)) continue
		if (key === 'fill' && value === 'currentColor') {
			fill = 'currentColor'
			continue
		}
		if (key === 'stroke' && value === 'none') {
			stroke = 'none'
			continue
		}
		if (key === 'opacity') {
			opacity = parseOpacity(name, value)
			continue
		}
		throw new TypeError(
			`[workbench] Tabler icon "${name}" <path> has unsupported attribute ${key}="${value}"`,
		)
	}
	return Object.freeze({
		d,
		...(fill === undefined ? {} : { fill }),
		...(stroke === undefined ? {} : { stroke }),
		...(opacity === undefined ? {} : { opacity }),
	})
}

function mergeInheritedStyle(
	path: WorkbenchIconPath,
	inherited: Readonly<{ fill?: 'currentColor'; stroke?: 'none'; opacity?: number }>,
): WorkbenchIconPath {
	const fill = path.fill ?? inherited.fill
	const stroke = path.stroke ?? inherited.stroke
	const opacity = path.opacity ?? inherited.opacity
	return Object.freeze({
		d: path.d,
		...(fill === undefined ? {} : { fill }),
		...(stroke === undefined ? {} : { stroke }),
		...(opacity === undefined ? {} : { opacity }),
	})
}

function isDefaultStrokeAttr(key: string, value: string): boolean {
	return (
		(key === 'fill' && value === 'none') ||
		(key === 'stroke' && value === 'currentColor') ||
		(key === 'stroke-linecap' && value === 'round') ||
		(key === 'stroke-linejoin' && value === 'round') ||
		(key === 'stroke-width' && value === '2')
	)
}

function parseOpacity(name: string, value: string): number {
	const parsed = Number(value)
	if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 1) {
		throw new TypeError(`[workbench] Tabler icon "${name}" has invalid opacity "${value}"`)
	}
	return parsed
}

function normalizeCandidate(input: string): string {
	return input
		.trim()
		.replace(/^Icon(?=[A-Z0-9])/, '')
		.replace(/^tabler:/, '')
		.replaceAll(/([a-z0-9])([A-Z])/g, '$1-$2')
		.replaceAll(/[_\s]+/g, '-')
		.toLowerCase()
		.replaceAll(/^-+|-+$/g, '')
}

function formatSuggestions(suggestions: readonly string[]): string {
	return suggestions.length > 0 ? `. Did you mean: ${suggestions.join(', ')}?` : '.'
}

function suggestCanonicalIcons(query: string, names: readonly string[], limit = 5): string[] {
	const needle = normalizeCandidate(query)
	if (!needle) return []
	const needleTokens = new Set(needle.split('-').filter(Boolean))
	const scored: Array<{ name: string; score: number }> = []

	for (const candidate of names) {
		const distance = boundedLevenshtein(needle, candidate, 4)
		const candidateTokens = candidate.split('-')
		let sharedTokens = 0
		for (const token of candidateTokens) {
			if (needleTokens.has(token)) sharedTokens += 1
		}
		const prefixMatch = candidate.startsWith(needle) || needle.startsWith(candidate)
		if (distance === undefined && sharedTokens === 0 && !prefixMatch) continue

		let score = 0
		if (prefixMatch) score += 40
		if (sharedTokens > 0) {
			score += (sharedTokens * 60) / Math.max(needleTokens.size, candidateTokens.length)
		}
		if (distance !== undefined) {
			score += Math.max(0, 50 - distance * 14)
		}
		// Slight preference for shorter names on tie
		score -= candidate.length * 0.1
		scored.push({ name: candidate, score })
	}

	scored.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
	return scored.slice(0, limit).map((item) => item.name)
}

function boundedLevenshtein(a: string, b: string, maxDistance: number): number | undefined {
	if (Math.abs(a.length - b.length) > maxDistance) return undefined
	const prev = Array.from<number>({ length: b.length + 1 })
	const curr = Array.from<number>({ length: b.length + 1 })
	for (let j = 0; j <= b.length; j += 1) prev[j] = j
	for (let i = 1; i <= a.length; i += 1) {
		curr[0] = i
		let rowMin = i
		const ca = a.charCodeAt(i - 1)
		for (let j = 1; j <= b.length; j += 1) {
			const cost = ca === b.charCodeAt(j - 1) ? 0 : 1
			const val = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost)
			curr[j] = val
			if (val < rowMin) rowMin = val
		}
		if (rowMin > maxDistance) return undefined
		for (let j = 0; j <= b.length; j += 1) prev[j] = curr[j]!
	}
	return prev[b.length]! <= maxDistance ? prev[b.length]! : undefined
}
