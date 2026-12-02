import {
	isMap,
	isNode,
	isScalar,
	isSeq,
	LineCounter,
	parseDocument,
	type Node,
	type Pair,
	type YAMLMap,
} from 'yaml'
import { configValueEqual } from '@pluxel/core/internal'
import { dumpDeploymentYaml, isDeploymentMapping } from './deployment-yaml'

/** Only writes and diagnostics need a concrete syntax tree. Loading uses js-yaml's value reader. */
export function deploymentSyntax(text: string) {
	const lineCounter = new LineCounter()
	const doc = parseDocument(text, {
		lineCounter,
		schema: 'failsafe',
		resolveKnownTags: false,
		keepSourceTokens: true,
		uniqueKeys: false,
	})
	if (doc.errors.length > 0) throw doc.errors[0]
	return { doc, lineCounter }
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

function afterLine(text: string, at: number): number {
	if (at > 0 && text[at - 1] === '\n') return at
	const end = text.indexOf('\n', at)
	return end < 0 ? text.length : end + 1
}

function pairEnd(pair: Pair): number {
	return range(pair.value ?? pair.key)[1]
}

/** Locate a direct Plugin node entry, including its own indentation and line ending. */
export function deploymentNodeRange(
	text: string,
	reference: string,
	syntax = deploymentSyntax(text),
): readonly [number, number] | undefined {
	const pluginNodes = findPair(syntax.doc.contents, 'pluginNodes')?.value
	if (!isMap(pluginNodes) || pluginNodes.flow) return undefined
	const pair = findPair(pluginNodes, reference)
	if (!pair || pair.srcToken?.start.some(({ type }) => type === 'explicit-key-ind'))
		return undefined
	const offset = range(pair.key)[0]
	const start = lineStart(text, offset)
	if (!/^ +$/.test(text.slice(start, offset))) return undefined
	return [start, afterLine(text, pairEnd(pair))]
}

type Edit = { start: number; end: number; text: string }
export async function editDeploymentText(
	text: string,
	before: Record<string, unknown>,
	after: Record<string, unknown>,
	options: { rewriteNode?: string; syntax?: ReturnType<typeof deploymentSyntax> } = {},
): Promise<string> {
	const { doc } = options.syntax ?? deploymentSyntax(text)
	if (!isMap(doc.contents)) throw new TypeError('pluxel.yaml root requires a mapping')
	const edits: Edit[] = []
	const eol = text.includes('\r\n') ? '\r\n' : '\n'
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
				!(node === pluginNodes && key === options.rewriteNode)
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
) {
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
export function deploymentPathAt(syntax: ReturnType<typeof deploymentSyntax>, offset: number) {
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
