import { RpcTarget, serialize } from 'capnweb'
import {
	assertDataField,
	checkedExports,
	sameFact,
	type CommandExports,
	type ExportedCommand,
} from './export'
import { cloneJsonValue } from '../internal/json'
import type { CommandFailure, ValidationIssue } from '../types'
import type { Result } from 'better-result'

export type CapnwebCommandFailure =
	| {
			readonly code: 'INPUT_VALIDATION'
			readonly message: string
			readonly issues: readonly Omit<ValidationIssue, 'meta'>[]
	  }
	| { readonly code: 'REJECTED'; readonly message: string; readonly reason: string }
	| {
			readonly code: Exclude<CommandFailure['code'], 'INPUT_VALIDATION' | 'REJECTED'>
			readonly message: string
	  }

function projectFailure(failure: CommandFailure): CapnwebCommandFailure {
	const { code, message } = failure
	if (code === 'INPUT_VALIDATION')
		return {
			code,
			message,
			issues: failure.issues.map((issue) => ({
				message: issue.message,
				...(issue.path ? { path: [...issue.path] } : {}),
				...(issue.code === undefined ? {} : { code: issue.code }),
			})),
		}
	if (code === 'REJECTED') return { code, message, reason: failure.reason }
	return { code, message }
}

function rejected(failure: CommandFailure): Error {
	return Object.assign(new Error(failure.message), { commandFailure: projectFailure(failure) })
}

const simpleCodes = new Set([
	'FORBIDDEN',
	'COMMAND_NOT_FOUND',
	'PUBLICATION_GONE',
	'ABORTED',
	'TIMEOUT',
	'DEPENDENCY',
	'INTERNAL',
	'OUTPUT_ENCODING',
	'OUTPUT_LIMIT',
])

export function readCommandFailure(error: unknown): CapnwebCommandFailure | undefined {
	if (!error || typeof error !== 'object') return undefined
	const value = Object.getOwnPropertyDescriptor(error, 'commandFailure')?.value
	if (!value || typeof value !== 'object' || typeof value.message !== 'string') return undefined
	if (value.code === 'REJECTED')
		return typeof value.reason === 'string' ? projectFailure(value) : undefined
	if (value.code === 'INPUT_VALIDATION') {
		if (
			!Array.isArray(value.issues) ||
			!value.issues.every(
				(issue: ValidationIssue) =>
					issue &&
					typeof issue.message === 'string' &&
					(issue.code === undefined || typeof issue.code === 'string') &&
					(issue.path === undefined ||
						(Array.isArray(issue.path) &&
							issue.path.every((x) => typeof x === 'string' || Number.isSafeInteger(x)))),
			)
		)
			return undefined
		return projectFailure(value)
	}
	return simpleCodes.has(value.code) ? projectFailure(value) : undefined
}

function checkOutput(value: unknown, path: string): void {
	if (!value || typeof value !== 'object') return
	for (const [key, child] of Object.entries(value)) {
		assertDataField(key, path, true)
		checkOutput(child, `${path}.${key}`)
	}
}

/** Create a session target. Resolve the trusted session's current exposure at every admission. */
export function createCommandTarget<Node>(
	current: () => CommandExports<Node>,
	execute: (
		command: ExportedCommand<Node>,
		input: unknown,
	) => Promise<Result<unknown, CommandFailure>>,
): RpcTarget {
	const initial = checkedExports(current())
	class Root extends RpcTarget {}
	for (const [group, methods] of Object.entries(initial)) {
		class Group extends RpcTarget {}
		for (const [name, captured] of Object.entries(methods)) {
			Object.defineProperty(Group.prototype, name, {
				async value(input: unknown) {
					const allowed = current()
					const selected =
						Object.hasOwn(allowed, group) && Object.hasOwn(allowed[group]!, name)
							? allowed[group]![name]
							: undefined
					if (!selected)
						throw rejected({ code: 'COMMAND_NOT_FOUND', message: 'Command is unavailable' })
					if (
						selected.name !== captured.name ||
						!sameFact(selected.node, captured.node) ||
						!sameFact(selected.inputSchema, captured.inputSchema) ||
						!sameFact(selected.outputSchema, captured.outputSchema)
					)
						throw rejected({ code: 'PUBLICATION_GONE', message: 'Command publication changed' })
					const result = await execute(selected, input)
					if (result.isErr()) throw rejected(result.error)
					try {
						const value = cloneJsonValue(result.value)
						checkOutput(value, `${group}.${name}`)
						serialize(value)
						return value
					} catch {
						throw rejected({
							code: 'OUTPUT_ENCODING',
							message: 'Command output cannot be delivered over Cap’n Web',
						})
					}
				},
			})
		}
		Object.defineProperty(Root.prototype, group, { value: () => new Group() })
	}
	return new Root()
}
