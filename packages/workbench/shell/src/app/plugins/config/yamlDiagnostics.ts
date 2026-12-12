import type { ConfigValidationErrors } from '@pluxel/services/management/client'
import { isMap, isPair, isScalar, isSeq, parseDocument, type Node } from 'yaml'

export type YamlDiagnostic = {
	from: number
	to: number
	line: number
	column: number
	severity: 'error' | 'warning'
	source: 'yaml' | 'schema'
	message: string
	path?: readonly (string | number)[]
}

export type YamlSyntaxCheckResult =
	| { ok: true; value: Readonly<Record<string, unknown>> }
	| { ok: false; diagnostics: YamlDiagnostic[] }

type JsYamlError = Error & {
	reason?: string
	mark?: {
		line?: number
		column?: number
		position?: number
	}
}

type PathError = Error & {
	path?: readonly (string | number)[]
}

export function lineColumnFromOffset(
	text: string,
	offset: number,
): { line: number; column: number } {
	const clamped = Math.max(0, Math.min(offset, text.length))
	let line = 1
	let lineStart = 0
	for (let index = 0; index < clamped; index++) {
		if (text.charCodeAt(index) === 10) {
			line++
			lineStart = index + 1
		}
	}
	return { line, column: clamped - lineStart + 1 }
}

export function offsetFromLineColumn(
	text: string,
	zeroBasedLine: number,
	zeroBasedColumn: number,
): number {
	const targetLine = Math.max(0, zeroBasedLine)
	let line = 0
	let offset = 0
	while (line < targetLine && offset < text.length) {
		const nextNewline = text.indexOf('\n', offset)
		if (nextNewline === -1) return text.length
		offset = nextNewline + 1
		line++
	}
	const lineEnd = text.indexOf('\n', offset)
	const maxCol = (lineEnd === -1 ? text.length : lineEnd) - offset
	return offset + Math.max(0, Math.min(zeroBasedColumn, maxCol))
}

function lineBoundsAt(text: string, offset: number): { from: number; to: number } {
	const clamped = Math.max(0, Math.min(offset, text.length))
	const lineEnd = text.indexOf('\n', clamped)
	const end = lineEnd === -1 ? text.length : lineEnd
	if (clamped < end) {
		const tokenEnd = text.slice(clamped, end).search(/[\s,}\]]/)
		if (tokenEnd > 0) return { from: clamped, to: clamped + tokenEnd }
		return { from: clamped, to: end }
	}
	const lineStart = text.lastIndexOf('\n', Math.max(0, clamped - 1)) + 1
	return { from: lineStart, to: Math.max(lineStart, end) }
}

function clampRange(text: string, from: number, to: number): { from: number; to: number } {
	const start = Math.max(0, Math.min(from, text.length))
	const end = Math.max(start, Math.min(to, text.length))
	return { from: start, to: end }
}

function nodeRange(
	text: string,
	node: Node | null | undefined,
): { from: number; to: number } | null {
	if (!node?.range) return null
	const [start, valueEnd] = node.range
	return clampRange(text, start, Math.max(start, valueEnd))
}

function keyText(node: unknown): string | undefined {
	if (!isScalar(node)) return undefined
	const v = node.value
	if (v === null || v === undefined) return String(v)
	if (
		typeof v === 'string' ||
		typeof v === 'number' ||
		typeof v === 'boolean' ||
		typeof v === 'bigint'
	) {
		return String(v)
	}
	return JSON.stringify(v)
}

export function locateYamlPathRange(
	text: string,
	path: readonly (string | number)[],
): { from: number; to: number } {
	const fallback = lineBoundsAt(text, 0)
	if (!text.trim() || path.length === 0) return fallback

	try {
		const doc = parseDocument(text, { keepSourceTokens: false, prettyErrors: false })
		let current: Node | null | undefined = doc.contents
		let lastGoodRange = nodeRange(text, current) ?? fallback

		for (const rawSegment of path) {
			if (!current) break
			const segment = String(rawSegment)

			if (isMap(current)) {
				const matched = current.items.find((pair) => isPair(pair) && keyText(pair.key) === segment)
				if (!matched) break
				const keyRange = nodeRange(text, matched.key as Node | null)
				const valueRange = nodeRange(text, matched.value as Node | null)
				if (valueRange) {
					lastGoodRange = keyRange ? clampRange(text, keyRange.from, valueRange.to) : valueRange
				} else if (keyRange) {
					lastGoodRange = keyRange
				}
				current = matched.value as Node | null
				continue
			}

			if (isSeq(current)) {
				// Handle YamlValueError omap segments like "key[0]" or "value[0]".
				const omapMatch = /^(key|value)\[(\d+)\]$/.exec(segment)
				if (omapMatch) {
					const idx = Number(omapMatch[2])
					const item = current.items[idx] as Node | undefined
					if (!item) break
					if (isMap(item) && item.items[0] && isPair(item.items[0])) {
						const pair = item.items[0]
						const target = (omapMatch[1] === 'key' ? pair.key : pair.value) as Node | null
						lastGoodRange = nodeRange(text, target) ?? nodeRange(text, item) ?? lastGoodRange
						current = target
						continue
					}
					lastGoodRange = nodeRange(text, item) ?? lastGoodRange
					current = item
					continue
				}

				const index = typeof rawSegment === 'number' ? rawSegment : Number(segment)
				if (!Number.isInteger(index) || index < 0 || index >= current.items.length) break
				const item = current.items[index] as Node | undefined
				if (!item) break
				lastGoodRange = nodeRange(text, item) ?? lastGoodRange
				current = item
				continue
			}

			break
		}

		return lastGoodRange
	} catch {
		return fallback
	}
}

export async function validateYamlSyntax(text: string): Promise<YamlSyntaxCheckResult> {
	try {
		const { parseConfigYaml } = await import('@pluxel/host/config-yaml')
		const value = parseConfigYaml(text)
		return { ok: true, value }
	} catch (error) {
		const jsYaml = error as JsYamlError
		if (jsYaml?.mark && typeof jsYaml.mark.line === 'number') {
			const zeroLine = Math.max(0, jsYaml.mark.line)
			const zeroCol = Math.max(0, jsYaml.mark.column ?? 0)
			const pos =
				typeof jsYaml.mark.position === 'number'
					? Math.max(0, Math.min(jsYaml.mark.position, text.length))
					: offsetFromLineColumn(text, zeroLine, zeroCol)
			const range = lineBoundsAt(text, pos)
			return {
				ok: false,
				diagnostics: [
					{
						from: range.from,
						to: range.to,
						line: zeroLine + 1,
						column: zeroCol + 1,
						severity: 'error',
						source: 'yaml',
						message: jsYaml.reason || jsYaml.message || 'YAML 语法错误',
					},
				],
			}
		}

		const pathErr = error as PathError
		const path = Array.isArray(pathErr?.path) && pathErr.path.length > 0 ? pathErr.path : undefined
		const range = path ? locateYamlPathRange(text, path) : lineBoundsAt(text, 0)
		const { line, column } = lineColumnFromOffset(text, range.from)
		const prefix = path ? `${formatIssuePath(path)}: ` : ''
		return {
			ok: false,
			diagnostics: [
				{
					from: range.from,
					to: range.to,
					line,
					column,
					severity: 'error',
					source: 'yaml',
					message: `${prefix}${error instanceof Error ? error.message : String(error)}`,
					path,
				},
			],
		}
	}
}

export function mapSchemaErrorsToYamlDiagnostics(
	text: string,
	errors: ConfigValidationErrors,
): YamlDiagnostic[] {
	const issues = Object.values(errors).flatMap((group) => Object.values(group).flat())
	return issues.map((issue) => {
		const range = locateYamlPathRange(text, issue.path)
		const { line, column } = lineColumnFromOffset(text, range.from)
		const label = issue.path.length > 0 ? `${formatIssuePath(issue.path)} · ` : ''
		return {
			from: range.from,
			to: range.to,
			line,
			column,
			severity: 'error',
			source: 'schema',
			message: `${label}${issue.message}`,
			path: issue.path,
		}
	})
}

export function formatIssuePath(path: readonly (string | number)[]): string {
	return path.reduce<string>(
		(prefix, part, index) =>
			typeof part === 'number' ? `${prefix}[${part}]` : index === 0 ? part : `${prefix}.${part}`,
		'',
	)
}
