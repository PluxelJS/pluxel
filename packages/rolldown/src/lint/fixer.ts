import { createHash } from 'node:crypto'
import { parseSource, type EstreeNode } from '../compiler/ast.ts'
import { visitorKeys } from 'oxc-parser'
import { collectLintFindings, lintSource, type SourceLintDiagnostic } from './checker.ts'
import type { PluxelLintGroups } from './lint-groups.ts'
import { mayTriggerSourceLint } from './rule-set.ts'
import type { TextEdit } from './shared/rule.ts'

export type AppliedEditsResult = Readonly<{
	code: string
	applied: number
}>

/**
 * Apply the maximal deterministic set of non-overlapping edit groups in a single pass.
 * Each group is atomic (either all edits in the group apply or none do).
 */
export function applyTextEditGroups(
	code: string,
	groups: readonly (readonly TextEdit[])[],
): AppliedEditsResult {
	const normalized: Array<
		Readonly<{ edits: readonly TextEdit[]; minStart: number; maxEnd: number }>
	> = []
	for (const group of groups) {
		if (group.length === 0) continue
		const sorted = [...group].sort((a, b) => a.start - b.start || a.end - b.end)
		let valid = true
		let cursor = -1
		for (const edit of sorted) {
			if (
				edit.start < 0 ||
				edit.end < edit.start ||
				edit.end > code.length ||
				edit.start < cursor
			) {
				valid = false
				break
			}
			cursor = edit.end
		}
		if (!valid) continue
		normalized.push({
			edits: sorted,
			minStart: sorted[0]!.start,
			maxEnd: sorted.at(-1)!.end,
		})
	}
	normalized.sort((a, b) => a.minStart - b.minStart || a.maxEnd - b.maxEnd)

	const accepted: TextEdit[] = []
	const occupied: Array<readonly [number, number]> = []
	const overlaps = (start: number, end: number): boolean =>
		occupied.some(([oStart, oEnd]) => {
			if (start === end && oStart === oEnd) return start === oStart
			if (start === end) return start > oStart && start < oEnd
			if (oStart === oEnd) return oStart > start && oStart < end
			return start < oEnd && end > oStart
		})

	let applied = 0
	for (const group of normalized) {
		if (group.edits.some((edit) => overlaps(edit.start, edit.end))) continue
		for (const edit of group.edits) {
			accepted.push(edit)
			occupied.push([edit.start, edit.end])
		}
		applied++
	}
	if (accepted.length === 0) return { code, applied: 0 }

	accepted.sort((a, b) => b.start - a.start || b.end - a.end)
	let next = code
	for (const edit of accepted) {
		next = next.slice(0, edit.start) + edit.text + next.slice(edit.end)
	}
	return { code: next, applied }
}

export type FixSourceResult = Readonly<{
	code: string
	changed: boolean
	converged: boolean
	diagnostics: readonly SourceLintDiagnostic[]
	parsed: ReturnType<typeof parseSource>
}>

const MAX_FIX_PASSES = 10

/** Run all enabled source lint fixes natively in-process until convergence. */
export function fixSource(
	code: string,
	filename: string,
	lint?: PluxelLintGroups,
	options: { maxPasses?: number } = {},
): FixSourceResult {
	const maxPasses = options.maxPasses ?? MAX_FIX_PASSES
	let current = code
	const seen = new Set<string>()

	for (let pass = 0; ; pass++) {
		const parsed = parseSource(current, filename)
		const result = { parsed, code: current, changed: current !== code }
		if (parsed.error) return { ...result, converged: false, diagnostics: [] }
		if (!mayTriggerSourceLint(current, lint)) return { ...result, converged: true, diagnostics: [] }
		const findings = collectLintFindings(
			parsed.program as unknown as EstreeNode,
			current,
			filename,
			visitorKeys,
			lint,
		)
		const editGroups = findings.flatMap(({ finding }) =>
			finding.edits?.length ? [finding.edits] : [],
		)
		if (editGroups.length > 0 && pass < maxPasses) {
			const hash = createHash('sha256').update(current).digest('hex')
			if (!seen.has(hash)) {
				seen.add(hash)
				const next = applyTextEditGroups(current, editGroups)
				if (next.applied && next.code !== current) {
					current = next.code
					continue
				}
			}
		}
		return {
			...result,
			converged: editGroups.length === 0,
			diagnostics: lintSource(parsed.program, current, filename, lint),
		}
	}
}
