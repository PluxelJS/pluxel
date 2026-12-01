import { expect, it, vi } from 'vitest'

vi.mock('capnweb', () => {
	throw new Error('Cap’n Web is not installed')
})

it('loads the standalone kernel and argv without a protocol runtime', async () => {
	const { defineCommand, Result } = await import('../src/index')
	const { createArgvRouter } = await import('../src/argv')
	const { obj, Type } = await import('../src/typebox')
	const command = defineCommand({
		name: 'echo',
		description: 'Echo',
		input: obj({ text: Type.String() }),
		execute: ({ text }) => Result.ok(text),
	})
	const router = createArgvRouter()
	using _binding = router.bind(command)
	const call = router.resolve('echo --text hello')
	expect(await call?.command.execute(call.candidate)).toMatchObject({ value: 'hello' })
})
