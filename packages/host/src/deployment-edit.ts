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

/** Writers quote canonical node keys. A unique standalone key permits parsing only its block.
 * The caller always verifies the edited document against its complete intended value. */
export function deploymentNodeRange(
	text: string,
	reference: string,
): readonly [number, number] | undefined {
	const marker = "'" + reference.replaceAll("'", "''") + "':"
	const key = text.indexOf(marker)
	if (key < 0 || text.includes(marker, key + marker.length)) return undefined
	const start = text.lastIndexOf('\n', key - 1) + 1
	const indent = text.slice(start, key)
	if (!/^ +$/.test(indent)) return undefined
	let end = text.indexOf('\n', key + marker.length)
	while (end >= 0 && end + 1 < text.length) {
		const next = end + 1
		let content = next
		while (text[content] === ' ') content++
		const first = text[content]
		if (
			first !== undefined &&
			first !== '#' &&
			first !== '\r' &&
			first !== '\n' &&
			content - next <= indent.length
		)
			return [start, next]
		end = text.indexOf('\n', content)
	}
	return [start, text.length]
}

type Edit = { start: number; end: number; text: string }
export async function editDeploymentText(
	text: string,
	before: Record<string, unknown>,
	after: Record<string, unknown>,
): Promise<string> {
	const { doc } = deploymentSyntax(text)
	if (!isMap(doc.contents)) throw new TypeError('pluxel.yaml root requires a mapping')
	const edits: Edit[] = []
	const eol = text.includes('\r\n') ? '\r\n' : '\n'
	function range(node: unknown) {
		if (!isNode(node) || !node.range) throw new Error('Cannot locate YAML edit unambiguously')
		return node.range
	}
	function valueStart(pair: Pair) {
		return pair.srcToken?.sep?.find((token) => token.type === 'tag')?.offset ?? range(pair.value)[0]
	}
	function lineStart(at: number) {
		return text.lastIndexOf('\n', at - 1) + 1
	}
	function afterLine(at: number) {
		if (at > 0 && text[at - 1] === '\n') return at
		const end = text.indexOf('\n', at)
		return end < 0 ? text.length : end + 1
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
		for (let i = 0; i < pairs.length; i++) {
			const { key, pair } = pairs[i]!
			if (removed(i)) {
				let j = i
				while (node.flow && j + 1 < pairs.length && removed(j + 1)) j++
				const last = pairs[j]!.pair
				if (node.flow) {
					const left = i > 0 ? pairs[i - 1]!.pair : undefined
					const right = pairs[j + 1]?.pair
					const start = left && !right ? range(left.value)[1] : range(pair.key)[0]
					const end = right ? range(right.key)[0] : range(last.value)[1]
					// A flow separator can carry another field's standalone comment.
					if (text.slice(start, end).includes('#') && (left || right))
						throw new Error('Ambiguous comments in removed flow fields')
					edits.push({ start, end, text: '' })
				} else {
					const start = lineStart(range(pair.key)[0])
					if (text.slice(start, range(pair.key)[0]).trim())
						throw new Error('Cannot safely delete compact YAML mapping entry')
					edits.push({ start, end: afterLine(range(last.value)[1]), text: '' })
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
				Object.keys(b).length > 0
			) {
				await walk(pair.value, a, b)
			} else {
				const start = valueStart(pair),
					end = range(pair.value)[1]
				let replacement = await dumpDeploymentYaml(b, true)
				if (start === end && text[start - 1] === ':') replacement = ' ' + replacement
				const token = pair.srcToken?.value
				if (token?.type === 'block-scalar' && token.props.some((prop) => prop.type === 'comment')) {
					const header = token.props.find((prop) => prop.type === 'block-scalar-header')
					if (!header || !('source' in header))
						throw new Error('Cannot locate YAML block scalar header')
					const newline = token.props.find((prop) => prop.type === 'newline')
					replacement += text.slice(header.offset + header.source.length, newline?.offset ?? end)
				}
				if (text.slice(start, end).endsWith('\n')) replacement += eol
				edits.push({ start, end, text: replacement })
			}
		}
		const additions = Object.keys(next).filter((key) => !Object.hasOwn(previous, key))
		if (additions.length === 0) return
		const values = Object.fromEntries(additions.map((key) => [key, next[key]]))
		if (node.flow) {
			let at = range(node)[1] - 1
			while (at > range(node)[0] + 1 && /[ \t]/.test(text[at - 1]!)) at--
			const encoded = await dumpDeploymentYaml(values, true)
			const body = encoded.slice(1, -1)
			edits.push({
				start: at,
				end: at,
				text: (pairs.some((_, i) => !removed(i)) ? ', ' : '') + body,
			})
		} else {
			const last = pairs.at(-1)?.pair
			if (!last) throw new Error('Cannot locate empty block mapping')
			const at = afterLine(range(last.value)[1])
			const first = range(pairs[0]!.pair.key)[0]
			const indent = text.slice(lineStart(first), first)
			if (indent.trim()) throw new Error('Cannot safely extend compact YAML mapping')
			const encoded = await dumpDeploymentYaml(values)
			const body = encoded
				.split('\n')
				.map((line) => indent + line)
				.join(eol)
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

export function locateDeploymentField(
	syntax: ReturnType<typeof deploymentSyntax>,
	path: readonly (string | number)[],
	keyLocation = false,
) {
	let current = syntax.doc.contents as Node | null
	for (const [index, key] of path.entries()) {
		if (keyLocation && index === path.length - 1 && isMap(current)) {
			const pair = current.items.find((item) => isScalar(item.key) && item.key.value === key)
			if (pair && isNode(pair.key)) current = pair.key
			break
		}
		if (!current || !('get' in current)) break
		const next = current.get(key, true)
		if (!isNode(next)) break
		current = next
	}
	if (!current?.range) return undefined
	const { line, col } = syntax.lineCounter.linePos(current.range[0])
	return { line, column: col }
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
