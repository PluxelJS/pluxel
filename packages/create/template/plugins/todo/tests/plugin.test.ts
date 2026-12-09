import { AuditPlugin } from '@example/audit-plugin'
import { TodoPlugin } from '@example/todo-plugin'
import { createTestHost } from '@pluxel/test'
import { describe, expect, it } from 'vitest'

describe('TodoPlugin', () => {
	it('uses validated config and attaches an optional Plugin when available', async () => {
		await using host = await createTestHost({ services: [] })
		await host.commit((change) => {
			change.start(AuditPlugin.nodeAddress())
			change.start(TodoPlugin.nodeAddress(), {
				initialConfig: { maxItems: 2, seedTitle: 'Read the docs' },
			})
		})

		const todos = host.require(TodoPlugin.nodeAddress())
		expect(todos.add('Build a Plugin')).toMatchObject({ ok: true })
		expect(todos.add('This exceeds the configured limit')).toEqual({
			ok: false,
			reason: 'limit-reached',
		})
		expect(todos.setCompleted('todo-1', true)?.completed).toBe(true)
		expect(todos.snapshot()).toMatchObject({ maxItems: 2, auditEnabled: true })
		expect(
			host
				.require(AuditPlugin.nodeAddress())
				.entries()
				.map((entry) => entry.message),
		).toEqual(['todo.added:todo-2', 'todo.completed:todo-1:true'])
	})

	it('keeps the optional integration absent-safe', async () => {
		await using host = await createTestHost({ services: [] })

		const todos = await host.start(TodoPlugin.nodeAddress())
		expect(todos.snapshot().auditEnabled).toBe(false)
	})
	it('restores changes and keeps an empty collection empty without replaying the seed', async () => {
		await using host = await createTestHost({ services: [] })
		let todos = await host.start(TodoPlugin.nodeAddress())
		expect(todos.add('Remember this task')).toMatchObject({ ok: true })
		todos.setCompleted('todo-2', true)
		todos.remove('todo-1')
		await host.restart(TodoPlugin.nodeAddress())
		todos = host.require(TodoPlugin.nodeAddress())
		expect(todos.snapshot().items).toEqual([
			{ id: 'todo-2', title: 'Remember this task', completed: true },
		])
		todos.remove('todo-2')
		await host.restart(TodoPlugin.nodeAddress())
		todos = host.require(TodoPlugin.nodeAddress())
		expect(todos.snapshot().items).toEqual([])
		expect(todos.add('Next task')).toMatchObject({ ok: true, item: { id: 'todo-3' } })
	})

	it('rejects corrupted restored rows before exposing Todo methods', async () => {
		await using host = await createTestHost({ services: [] })
		const todos = await host.start(TodoPlugin.nodeAddress())
		const state = todos.ctx.state
		const store = await state.open<unknown>({})
		store.setState(() => ({
			nextId: 2,
			items: [{ id: 'todo-1', title: 'Read', completed: 'invalid' }],
		}))
		await state.flush()
		await host.stop(TodoPlugin.nodeAddress())
		const failure = await host.commitExpectFail((change) => change.start(TodoPlugin.nodeAddress()))
		expect(failure.lifecycleReport.issues).toContainEqual(
			expect.objectContaining({ kind: 'start-failed' }),
		)
	})

	it('does not replace a valid empty snapshot with its initial seed', async () => {
		await using host = await createTestHost({ services: [] })
		const todos = await host.start(TodoPlugin.nodeAddress())
		const state = todos.ctx.state
		const store = await state.open({ nextId: 1, items: [] })
		store.setState(() => ({ nextId: 1, items: [] }))
		await state.flush()
		await host.restart(TodoPlugin.nodeAddress())
		expect(host.require(TodoPlugin.nodeAddress()).snapshot().items).toEqual([])
	})
})
