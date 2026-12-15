import { normalizeTodoTitle, type TodoItem } from '@example/domain'
import type { AuditPlugin } from '@example/audit-plugin'
import { CONFIG_SCHEMA } from '@pluxel/core/toolchain'
import { BasePlugin, definePluginRef, Plugin } from '@pluxel/core'
import type { Store } from '@pluxel/core/store'
import * as v from 'valibot'

export const TodoConfig = v.object({
	maxItems: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(100)), 20),
	seedTitle: v.optional(v.string(), 'Explore the Pluxel starter'),
})

const Audit = definePluginRef<AuditPlugin>()

interface TodoState {
	items: TodoItem[]
	nextId: number
}

export type TodoSnapshot = Readonly<{
	items: readonly TodoItem[]
	maxItems: number
	auditEnabled: boolean
}>

export type AddTodoResult =
	| Readonly<{ ok: true; item: TodoItem }>
	| Readonly<{ ok: false; reason: 'limit_reached' }>

@Plugin({ displayName: 'Example todos' })
export class TodoPlugin extends BasePlugin {
	declare static readonly [CONFIG_SCHEMA]: typeof TodoConfig
	private readonly config = this.configs.use(TodoConfig)
	private store?: Store<TodoState>
	private audit: AuditPlugin | undefined

	protected override async init(): Promise<void> {
		// These initial values apply only when the Host has no snapshot for this node.
		const store = await this.ctx.state.open<TodoState>({
			nextId: 2,
			items: [{ id: 'todo-1', title: normalizeTodoTitle(this.config.seedTitle), completed: false }],
		})
		validateTodos(store.state)
		this.store = store
		const audit = this.plugins.optional(Audit)
		this.audit = audit
		if (audit)
			this.ctx.effects.defer(() => {
				this.audit = undefined
			})
	}

	snapshot(): TodoSnapshot {
		return {
			items: this.requireStore().state.items.map((item) => ({ ...item })),
			maxItems: this.config.maxItems,
			auditEnabled: this.audit !== undefined,
		}
	}

	/** Native mutations update memory now; the Host saves and drains the Store. */
	add(title: string): AddTodoResult {
		const store = this.requireStore()
		if (store.state.items.length >= this.config.maxItems) {
			return { ok: false, reason: 'limit_reached' }
		}
		const { nextId } = store.state
		if (nextId >= Number.MAX_SAFE_INTEGER) throw new RangeError('Todo IDs are exhausted')
		const item: TodoItem = {
			id: `todo-${nextId}`,
			title: normalizeTodoTitle(title),
			completed: false,
		}
		store.setState((state) => ({ items: [...state.items, item], nextId: nextId + 1 }))
		this.audit?.record(`todo.added:${item.id}`)
		return { ok: true, item: { ...item } }
	}

	setCompleted(id: string, completed: boolean): TodoItem | undefined {
		if (typeof completed !== 'boolean') throw new TypeError('Todo completion must be boolean')
		const store = this.requireStore()
		const item = store.state.items.find((candidate) => candidate.id === id)
		if (!item) return undefined
		const updated = { ...item, completed }
		store.setState((state) => ({
			...state,
			items: state.items.map((candidate) => (candidate.id === id ? updated : candidate)),
		}))
		this.audit?.record(`todo.completed:${id}:${completed}`)
		return updated
	}

	remove(id: string): boolean {
		const store = this.requireStore()
		if (!store.state.items.some((item) => item.id === id)) return false
		store.setState((state) => ({ ...state, items: state.items.filter((item) => item.id !== id) }))
		return true
	}

	private requireStore(): Store<TodoState> {
		if (!this.store) throw new Error('TodoPlugin is not initialized')
		return this.store
	}
}

const TodoSnapshotSchema = v.strictObject({
	nextId: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
	items: v.pipe(
		v.array(v.strictObject({ id: v.string(), title: v.string(), completed: v.boolean() })),
		v.maxLength(100),
	),
})

function validateTodos(state: TodoState): void {
	const { nextId, items } = v.parse(TodoSnapshotSchema, state)
	const ids = new Set<string>()
	for (const { id, title } of items) {
		const index = Number(id.slice('todo-'.length))
		if (
			!/^todo-[1-9][0-9]*$/.test(id) ||
			!Number.isSafeInteger(index) ||
			index >= nextId ||
			ids.has(id)
		) {
			throw new TypeError('Todo ID is inconsistent with nextId')
		}
		ids.add(id)
		if (normalizeTodoTitle(title) !== title)
			throw new TypeError('Stored Todo titles must be normalized')
	}
}
