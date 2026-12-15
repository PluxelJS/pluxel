import { describe, expect, it } from 'vitest'
import { defineCommand, Result, type Command } from '../src/index'
import { snapshotCommand } from '../src/snapshot'
import { Type } from '../src/typebox'

const defined = () =>
	defineCommand({
		name: 'snapshot.read',
		description: 'Read a value.',
		input: Type.Object({}),
		execute: () => Result.ok('defined'),
	})

describe('command snapshots', () => {
	it('captures a detached descriptor and execute method while preserving the receiver', async () => {
		const original = defined()
		const source = {
			name: original.name,
			descriptor: { ...original.descriptor, inputSchema: { type: 'object', properties: {} } },
			value: 'receiver',
			async execute() {
				return Result.ok(this.value)
			},
		}
		const captured = snapshotCommand(source)
		source.descriptor.description = 'changed'
		source.descriptor.inputSchema.type = 'string'
		source.execute = async () => Result.ok('replacement')
		expect(captured.descriptor.description).toBe(original.descriptor.description)
		expect(captured.descriptor.inputSchema.type).toBe('object')
		expect(Object.isFrozen(captured.descriptor.inputSchema)).toBe(true)
		const result = await captured.execute({})
		expect(result.unwrap()).toBe('receiver')
	})

	it.each([
		{ name: '' },
		{ execute: undefined },
		{ descriptor: { name: 'other', description: 'Other.', inputSchema: { type: 'object' } } },
		{ descriptor: { name: 'snapshot.read', description: '', inputSchema: { type: 'object' } } },
		{
			descriptor: { name: 'snapshot.read', description: 'Read.', inputSchema: { type: 'string' } },
		},
	])('rejects malformed command structure before publication: %j', (change) => {
		expect(() => snapshotCommand({ ...defined(), ...change } as unknown as Command)).toThrow(
			expect.objectContaining({ _tag: 'CommandConfigError' }),
		)
	})
})
