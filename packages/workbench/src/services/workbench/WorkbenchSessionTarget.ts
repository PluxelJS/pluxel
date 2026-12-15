import { parsePluginNodeAddress } from '@pluxel/core'
import { parseWorkbenchOpenableIdentity } from '@pluxel/core/federation'
import { RpcTarget } from 'capnweb'
import type { WorkbenchEntryLink, WorkbenchPrincipal } from '../../workbench/definition.ts'
import type {
	WorkbenchLayoutInput,
	WorkbenchLayout,
	WorkbenchOpenEntryInput,
	WorkbenchInternalOpenEntryResult,
	WorkbenchInternalSessionApi,
} from '../../workbench/client-protocol.ts'
import { assertWorkbenchPortableValue } from '../../workbench/portable-value.ts'
import { OpenedEntryLease, WorkbenchRegistry } from './WorkbenchRegistry.ts'

const sessionControls = new WeakMap<
	WorkbenchSessionTarget,
	{ expire(cause: unknown): void; signal: AbortSignal }
>()

export class WorkbenchSessionTarget extends RpcTarget implements WorkbenchInternalSessionApi {
	readonly #controller = new AbortController()
	readonly #opened = new Set<OpenedEntryLease>()
	#active = true

	constructor(
		private readonly registry: WorkbenchRegistry,
		private readonly principal: WorkbenchPrincipal,
		private readonly onDispose: () => void,
		private readonly initialShortcuts: readonly WorkbenchEntryLink[] = [],
	) {
		super()
		sessionControls.set(this, {
			expire: (cause) => this.#expire(cause),
			signal: this.#controller.signal,
		})
	}

	layoutDto(input: WorkbenchLayoutInput): WorkbenchLayout {
		this.#assertActive()
		const layout = Object.freeze({
			...this.registry.getLayout(parseLayoutInput(input).target),
			initialShortcuts: this.initialShortcuts,
		})
		assertWorkbenchPortableValue(layout, 'Workbench layout')
		return layout
	}

	async openEntry(input: WorkbenchOpenEntryInput): Promise<WorkbenchInternalOpenEntryResult> {
		this.#assertActive()
		return await this.registry.openEntry(
			this.principal,
			this.#controller.signal,
			parseOpenEntryInput(input),
			this.#opened,
		)
	}

	#expire(cause: unknown): void {
		if (!this.#active) return
		this.#active = false
		this.#controller.abort(cause)
		const openedEntries = [...this.#opened]
		for (const opened of openedEntries) opened.close()
		this.#opened.clear()
		this.onDispose()
	}

	[Symbol.dispose](): void {
		this.#expire(new Error('Workbench session closed'))
	}

	#assertActive(): void {
		if (!this.#active) throw this.#controller.signal.reason
	}
}

export function expireWorkbenchSession(target: WorkbenchSessionTarget, cause: unknown): void {
	const control = sessionControls.get(target)
	if (!control) throw new TypeError('[workbench] invalid session target')
	control.expire(cause)
}

export function workbenchSessionSignal(target: WorkbenchSessionTarget): AbortSignal {
	const control = sessionControls.get(target)
	if (!control) throw new TypeError('[workbench] invalid session target')
	return control.signal
}

function parseLayoutInput(input: unknown): WorkbenchLayoutInput {
	const record = readExactRecord(input, 'layout input', ['target'])
	return Object.freeze({
		target: record.target === null ? null : parsePluginNodeAddress(record.target),
	})
}

function parseOpenEntryInput(input: unknown): WorkbenchOpenEntryInput {
	const record = readExactRecord(input, 'openEntry input', [
		'layoutRevision',
		'target',
		'descriptor',
		'location',
	])
	if (!Number.isSafeInteger(record.layoutRevision) || (record.layoutRevision as number) < 0) {
		throw new TypeError('[workbench] openEntry.layoutRevision must be a non-negative safe integer')
	}
	if (
		record.location !== undefined &&
		(typeof record.location !== 'string' || record.location.length > 4096)
	) {
		throw new TypeError('[workbench] openEntry.location must be a bounded string')
	}
	return Object.freeze({
		layoutRevision: record.layoutRevision as number,
		target: parsePluginNodeAddress(record.target),
		descriptor: parseWorkbenchOpenableIdentity(record.descriptor),
		...(record.location === undefined ? {} : { location: record.location as string }),
	})
}

function readExactRecord(
	input: unknown,
	label: string,
	keys: readonly string[],
): Record<string, unknown> {
	if (!input || typeof input !== 'object' || Array.isArray(input)) {
		throw new TypeError(`[workbench] ${label} must be an object`)
	}
	const record = input as Record<string, unknown>
	const actual = Object.keys(record).sort()
	const allowed = new Set(keys)
	if (actual.some((key) => !allowed.has(key))) {
		throw new TypeError(`[workbench] ${label} includes unsupported fields`)
	}
	for (const key of keys) {
		if (key === 'location') continue
		if (!Object.hasOwn(record, key)) throw new TypeError(`[workbench] ${label}.${key} is required`)
	}
	return record
}
