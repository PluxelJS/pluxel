import {
	isMap,
	isNode,
	isScalar,
	isSeq,
	LineCounter,
	parseDocument,
	type Document,
	type Node,
	type Pair,
	type YAMLMap,
} from 'yaml'
import { configValueEqual } from '@pluxel/core/internal'
import {
	COLLECTION_STYLE,
	EVENT_ID,
	SCALAR_STYLE,
	getScalarValue,
	parseEvents,
	type Event,
} from 'js-yaml'
import { dumpDeploymentYaml, isDeploymentMapping } from './deployment-yaml'

/** Only writes and diagnostics need a concrete syntax tree. Loading uses js-yaml's value reader. */
export function deploymentSyntax(
	text: string,
	lineEndingsFrom: string = text,
): {
	text: string
	doc: Document.Parsed
	lineCounter: LineCounter
	eol: '\r\n' | '\n'
} {
	const lineCounter = new LineCounter()
	const doc = parseDocument(text, {
		lineCounter,
		schema: 'failsafe',
		resolveKnownTags: false,
		keepSourceTokens: true,
		uniqueKeys: false,
	})
	if (doc.errors.length > 0) throw doc.errors[0]
	return { text, doc, lineCounter, eol: lineEndingsFrom.includes('\r\n') ? '\r\n' : '\n' }
}

// Concrete trees are read-only. Index each mapping once when resolving field locations.
const pairIndexes = new WeakMap<YAMLMap, Map<unknown, Pair>>()

function findPair(node: unknown, key: string | number): Pair | undefined {
	if (!isMap(node)) return undefined
	let pairs = pairIndexes.get(node)
	if (!pairs) {
		pairs = new Map()
		for (const item of node.items) {
			if (isScalar(item.key) && !pairs.has(item.key.value)) pairs.set(item.key.value, item)
		}
		pairIndexes.set(node, pairs)
	}
	return pairs.get(key)
}

function range(node: unknown): readonly [number, number, number] {
	if (!isNode(node) || !node.range) throw new Error('Cannot locate YAML edit unambiguously')
	return node.range
}

function lineStart(text: string, at: number): number {
	return text.lastIndexOf('\n', at - 1) + 1
}

function isPlainBlock(event: Event) {
	return (
		event.type === EVENT_ID.MAPPING &&
		event.style === COLLECTION_STYLE.BLOCK &&
		event.tagStart === -1 &&
		event.anchorStart === -1
	)
}

/** Search direct pairs, skipping the nested mapping or sequence that forms each value. */
function findBlockPair(text: string, events: Event[], map: number, name: string) {
	if (!isPlainBlock(events[map]!)) return undefined
	let index = map + 1
	while (events[index]!.type !== EVENT_ID.POP) {
		const key = events[index++]!
		if (key.type !== EVENT_ID.SCALAR) return undefined
		const value = index
		let depth = 0
		do {
			const type = events[index++]!.type
			if (type === EVENT_ID.MAPPING || type === EVENT_ID.SEQUENCE) depth++
			else if (type === EVENT_ID.POP) depth--
		} while (depth > 0)
		if (getScalarValue(text, key) === name) return { key, value, sibling: events[index]! }
	}
	return undefined
}

/** Parser offsets exclude the delimiters of quoted scalars. */
function inlineScalar(text: string, event: Event) {
	if (
		event.type !== EVENT_ID.SCALAR ||
		event.valueStart < 0 ||
		event.tagStart !== -1 ||
		event.anchorStart !== -1
	)
		return undefined
	const quoted =
		event.style === SCALAR_STYLE.SINGLE_QUOTED || event.style === SCALAR_STYLE.DOUBLE_QUOTED
	if (!quoted && event.style !== SCALAR_STYLE.PLAIN) return undefined
	const start = event.valueStart - Number(quoted)
	const end = event.valueEnd + Number(quoted)
	const line = lineStart(text, start)
	if (start >= end || lineStart(text, end - 1) !== line) return undefined
	return { start, end, line }
}

/** A single-line implicit key starts after indentation and ends just before its colon. */
function mappingLine(text: string, event: Event): number | undefined {
	const token = inlineScalar(text, event)
	if (!token || !/^ *$/.test(text.slice(token.line, token.start))) return undefined
	let colon = token.end
	while (text[colon] === ' ' || text[colon] === '\t') colon++
	return text[colon] === ':' ? token.line : undefined
}

/** Each block entry ends at its next sibling, or inherits the enclosing entry's end. */
export function* deploymentEntryRanges(
	text: string,
	path: readonly string[],
): Generator<{ start: number; end: number; value: Event; block: boolean }, void, undefined> {
	const events = parseEvents(text, { filename: 'pluxel.yaml' })
	const doc = events[0]
	if (doc?.type !== EVENT_ID.DOCUMENT || doc.explicitEnd || doc.directives.length > 0) return
	let map = 1
	let end = text.length
	for (const key of path) {
		const pair = findBlockPair(text, events, map, key)
		if (!pair) return
		const start = mappingLine(text, pair.key)
		const boundary = pair.sibling.type === EVENT_ID.POP ? end : mappingLine(text, pair.sibling)
		if (start === undefined || boundary === undefined || start >= boundary) return
		map = pair.value
		end = boundary
		const value = events[map]!
		yield { start, end, value, block: isPlainBlock(value) }
	}
}

function changedConfigField(before: unknown, after: unknown) {
	if (!isDeploymentMapping(before) || !isDeploymentMapping(after)) return undefined
	const keys = Object.keys(before)
	if (keys.length !== Object.keys(after).length) return undefined
	let field: { key: string; before: unknown; after: unknown } | undefined
	for (const key of keys) {
		if (!Object.hasOwn(after, key)) return undefined
		if (configValueEqual(before[key], after[key])) continue
		if (field) return undefined
		field = { key, before: before[key], after: after[key] }
	}
	return field
}

/** Replacing only the scalar must preserve the same line ending and comment as a full edit. */
function inlineValueRange(text: string, keyLine: number, value: Event) {
	const token = inlineScalar(text, value)
	if (!token || token.line !== keyLine) return undefined
	const newline = text.indexOf('\n', token.end)
	const crlf = newline >= 0 && text[newline - 1] === '\r'
	if (newline >= 0 && !crlf && text.includes('\r\n')) return undefined
	const tail = text.slice(token.end, newline < 0 ? text.length : newline - Number(crlf))
	return tail === '' || /^[ \t]+#[^\r\n]*$/.test(tail) ? token : undefined
}

export async function editDeploymentNodeText(
	text: string,
	ref: string,
	before: Record<string, unknown>,
	after: Record<string, unknown>,
	hasPeers: boolean,
): Promise<string | undefined> {
	const field = changedConfigField(before.config, after.config)
	if (!field && !hasPeers) return undefined
	const path = ['pluginNodes', ref]
	if (field) path.push('config', field.key)
	const [, node, , leaf] = deploymentEntryRanges(text, path)
	if (field && leaf && (field.after === null || typeof field.after !== 'object')) {
		const token = inlineValueRange(text, leaf.start, leaf.value)
		if (token) {
			const encoded = await dumpDeploymentYaml(field.after)
			if (!encoded.includes('\n'))
				return text.slice(0, token.start) + encoded + text.slice(token.end)
		}
	}
	const span = leaf ?? (hasPeers && node?.block ? node : undefined)
	if (!span) return undefined
	const change = leaf && field ? field : { key: ref, before, after }
	const { start, end } = span
	const edited = await editDeploymentText(
		deploymentSyntax(text.slice(start, end), text),
		{ [change.key]: change.before },
		{ [change.key]: change.after },
	)
	return text.slice(0, start) + edited + text.slice(end)
}

function afterLine(text: string, at: number): number {
	if (at > 0 && text[at - 1] === '\n') return at
	const end = text.indexOf('\n', at)
	return end < 0 ? text.length : end + 1
}

function pairEnd(pair: Pair): number {
	return range(pair.value ?? pair.key)[1]
}

type Edit = { start: number; end: number; text: string }
export async function editDeploymentText(
	syntax: ReturnType<typeof deploymentSyntax>,
	before: Record<string, unknown>,
	after: Record<string, unknown>,
	rewriteNode?: string,
): Promise<string> {
	const { doc, text, eol } = syntax
	if (!isMap(doc.contents)) throw new TypeError('pluxel.yaml root requires a mapping')
	const edits: Edit[] = []
	const pluginNodes = findPair(doc.contents, 'pluginNodes')?.value

	async function replaceValue(node: YAMLMap, pair: Pair, value: unknown) {
		const colon = pair.srcToken?.sep?.find((token) => token.type === 'map-value-ind')?.offset
		const tag = pair.srcToken?.sep?.find((token) => token.type === 'tag')?.offset
		const end = pairEnd(pair)
		const encoded = await dumpDeploymentYaml(value, node.flow)
		if (node.flow) {
			if (colon === undefined) {
				const offset = range(pair.key)[1]
				edits.push({ start: offset, end: offset, text: ': ' + encoded })
				return
			}
			const start = tag ?? (pair.value ? range(pair.value)[0] : colon + 1)
			const prefix = start === colon + 1 ? ' ' : ''
			const suffix = text[end] === '#' ? ' ' : ''
			edits.push({ start, end, text: prefix + encoded + suffix })
			return
		}
		const indent = node.srcToken?.type === 'block-map' ? node.srcToken.indent : 0
		const childIndent = ' '.repeat(indent + 2)
		const standalone =
			encoded.includes('\n') ||
			(Array.isArray(value) && value.length > 0) ||
			(isDeploymentMapping(value) && Object.keys(value).length > 0)
		if (colon === undefined) {
			// YAML permits an explicit key on a line of its own with an implicit null value.
			const at = range(pair.key)[1]
			const body = standalone ? eol + indentLines(encoded, childIndent, eol) : ' ' + encoded
			edits.push({ start: at, end: at, text: eol + ' '.repeat(indent) + ':' + body })
			return
		}
		const firstLine = lineStart(text, colon)
		const last = afterLine(text, end)
		const comments = new Map<number, string>()
		const token = pair.srcToken?.value
		for (const item of [
			...(pair.srcToken?.sep ?? []),
			...(token?.type === 'block-scalar' ? token.props : []),
		]) {
			if (item.type === 'comment' && item.offset < last) comments.set(item.offset, item.source)
		}
		const tail = /^[ \t]*(#[^\r\n]*)/.exec(text.slice(end, last))
		if (tail) comments.set(end + tail[0].length - tail[1]!.length, tail[1]!)
		let inline = ''
		const following: string[] = []
		for (const [at, comment] of comments) {
			if (lineStart(text, at) === firstLine) {
				let start = at
				while (start > colon + 1 && /[ \t]/.test(text[start - 1]!)) start--
				inline = (text.slice(start, at) || ' ') + comment
			} else following.push(childIndent + comment)
		}
		const from = tag ?? (pair.value ? range(pair.value)[0] : colon + 1)
		const spacing = text.slice(colon + 1, from)
		const leading = /^[ \t]+$/.test(spacing) ? spacing : ' '
		const replacement = standalone
			? [inline, ...following, indentLines(encoded, childIndent, eol)].join(eol)
			: [leading + encoded + inline, ...following].join(eol)
		edits.push({
			start: colon + 1,
			end: last,
			text: replacement + (text[last - 1] === '\n' ? eol : ''),
		})
	}

	async function walk(
		node: YAMLMap,
		previous: Record<string, unknown>,
		next: Record<string, unknown>,
	) {
		const pairs = node.items.map((pair) => {
			if (!isScalar(pair.key) || typeof pair.key.value !== 'string')
				throw new Error('Cannot locate YAML key')
			return { key: pair.key.value, pair }
		})
		const removed = (index: number) => !Object.hasOwn(next, pairs[index]!.key)
		const lastSurvivor = pairs.findLastIndex((_, index) => !removed(index))
		const trailingComma =
			node.srcToken?.type === 'flow-collection'
				? node.srcToken.items[pairs.length]?.start.find((token) => token.type === 'comma')
				: undefined
		const close = node.flow ? range(node)[1] - 1 : undefined
		for (let i = 0; i < pairs.length; i++) {
			const { key, pair } = pairs[i]!
			if (removed(i)) {
				let j = i
				while (node.flow && j + 1 < pairs.length && removed(j + 1)) j++
				const last = pairs[j]!.pair
				if (node.flow) {
					const left = i > 0 ? pairs[i - 1]!.pair : undefined
					const right = pairs[j + 1]?.pair
					const start = left && !right ? pairEnd(left) : range(pair.key)[0]
					const end = right
						? range(right.key)[0]
						: trailingComma
							? trailingComma.offset + 1
							: pairEnd(last)
					const leftValue = left?.srcToken?.value
					const inRange = [
						...(leftValue && 'end' in leftValue ? (leftValue.end ?? []) : []),
						...(right?.srcToken?.start ?? []),
					]
					const comments = inRange.filter(
						(token) => token.type === 'comment' && token.offset >= start && token.offset < end,
					)
					edits.push({
						start,
						end,
						text: comments.map((token) => ' ' + token.source + eol).join(''),
					})
				} else {
					const from = range(pair.key)[0]
					const start = lineStart(text, from)
					if (
						text.slice(start, from).trim() &&
						!pair.srcToken?.start.some(({ type }) => type === 'explicit-key-ind')
					)
						throw new Error('Cannot safely delete compact YAML mapping entry')
					edits.push({ start, end: afterLine(text, pairEnd(last)), text: '' })
				}
				i = j
				continue
			}
			const a = previous[key],
				b = next[key]
			if (Object.is(a, b) || configValueEqual(a, b)) continue
			if (
				isMap(pair.value) &&
				isDeploymentMapping(a) &&
				isDeploymentMapping(b) &&
				Object.keys(b).length > 0 &&
				(!pair.value.flow || node.flow || Object.keys(a).length > 0) &&
				!(node === pluginNodes && key === rewriteNode)
			) {
				const checkpoint = edits.length
				try {
					await walk(pair.value, a, b)
					continue
				} catch (error) {
					edits.length = checkpoint
					// Replacing this mapping could discard the original text of unrelated nodes.
					if (pair.value === pluginNodes) throw error
				}
			}
			await replaceValue(node, pair, b)
		}
		const additions = Object.keys(next).filter((key) => !Object.hasOwn(previous, key))
		if (additions.length === 0) return
		const values = Object.fromEntries(additions.map((key) => [key, next[key]]))
		if (close !== undefined) {
			const flow = await dumpDeploymentYaml(values, true)
			const body = flow.slice(1, -1)
			const survivor = pairs[lastSurvivor]
			const comma = lastSurvivor === pairs.length - 1 ? trailingComma : undefined
			const endOfSurvivor = survivor ? pairEnd(survivor.pair) : undefined
			let at = comma
				? comma.offset + 1
				: (endOfSurvivor ?? (pairs[0] ? range(pairs[0].pair.key)[0] : close))
			let prefix = survivor ? (comma ? ' ' : ', ') : ''
			if (lastSurvivor === pairs.length - 1 && /[\r\n]/.test(text.slice(at, close))) {
				if (survivor && !comma) edits.push({ start: at, end: at, text: ',' })
				at = close
				prefix = ''
			}
			edits.push({ start: at, end: at, text: prefix + body })
		} else {
			const last = pairs.at(-1)?.pair
			if (!last) throw new Error('Cannot locate empty block mapping')
			const at = afterLine(text, pairEnd(last))
			const indent = ' '.repeat(node.srcToken?.type === 'block-map' ? node.srcToken.indent : 0)
			const body = indentLines(await dumpDeploymentYaml(values), indent, eol)
			edits.push({
				start: at,
				end: at,
				text: (at > 0 && text[at - 1] !== '\n' ? eol : '') + body + eol,
			})
		}
	}
	await walk(doc.contents, before, after)
	let cursor = 0
	const pieces: string[] = []
	for (const edit of edits.sort((a, b) => a.start - b.start || a.end - b.end)) {
		if (edit.start < cursor) throw new Error('Overlapping YAML edits')
		pieces.push(text.slice(cursor, edit.start), edit.text)
		cursor = edit.end
	}
	pieces.push(text.slice(cursor))
	return pieces.join('')
}

function indentLines(text: string, indent: string, eol: string): string {
	return text
		.split('\n')
		.map((line) => indent + line)
		.join(eol)
}

export function locateDeploymentField(
	syntax: ReturnType<typeof deploymentSyntax>,
	path: readonly (string | number)[],
	keyLocation = false,
): { line: number; column: number; locatedPath?: (string | number)[] } | undefined {
	let current = syntax.doc.contents as Node | null
	const locatedPath: (string | number)[] = []
	for (const [index, key] of path.entries()) {
		if (isMap(current)) {
			const pair = findPair(current, key)
			if (!pair) break
			const next = keyLocation && index === path.length - 1 ? pair.key : pair.value
			current = isNode(next) ? next : (pair.key as Node)
		} else if (isSeq(current)) {
			const next = typeof key === 'number' ? current.items[key] : undefined
			if (!isNode(next)) break
			current = next
		} else break
		locatedPath.push(key)
	}
	if (!current?.range || (path.length > 0 && locatedPath.length === 0)) return undefined
	const { line, col } = syntax.lineCounter.linePos(current.range[0])
	return {
		line,
		column: col,
		...(locatedPath.length === path.length ? {} : { locatedPath }),
	}
}

/** Reverse source lookup is only needed when the YAML constructor reports a marked parse error. */
export function deploymentPathAt(
	syntax: ReturnType<typeof deploymentSyntax>,
	offset: number,
): (string | number)[] {
	const path: (string | number)[] = []
	let current = syntax.doc.contents
	while (isMap(current) || isSeq(current)) {
		if (isMap(current)) {
			const pair = current.items.findLast(
				({ key }) => isScalar(key) && key.range && key.range[0] <= offset,
			)
			if (!pair || !isScalar(pair.key) || typeof pair.key.value !== 'string') break
			path.push(pair.key.value)
			current = isNode(pair.value) ? pair.value : null
		} else {
			const tokens = current.srcToken
			const index = current.items.findLastIndex((item, i) => {
				const tag = tokens?.items[i]?.start.find((token) => token.type === 'tag')
				const start = tag?.offset ?? (isNode(item) ? item.range?.[0] : undefined)
				return start !== undefined && start <= offset
			})
			if (index < 0) break
			path.push(index)
			const child = current.items[index]
			current = isNode(child) ? child : null
		}
		if (!current?.range || offset < current.range[0] || offset > current.range[2]) break
	}
	return path
}
