import { deepFreeze } from './internal/freeze'
import { cloneJsonValue, isStrictJsonSnapshot, markStrictJsonSnapshot } from './internal/json'
import { schemaReferences } from './schema-references'
import { CommandConfigError } from './failures'
import { type Command, type CommandContext, type CommandDescriptor } from './types'

/**
 * Capture a command's descriptor and execute function without publishing it.
 * The frozen facade preserves the original receiver and execution lifetime. It does not
 * validate inputs, supervise results, or turn an existing publication into a new definition.
 */
export function snapshotCommand<I, O, Ctx extends CommandContext>(
	command: Command<I, O, Ctx>,
): Command<I, O, Ctx> {
	try {
		const { name, execute } = command
		if (typeof name !== 'string' || !/^[A-Za-z0-9_.-]{1,128}$/.test(name)) {
			throw new TypeError(
				'Command name must contain 1-128 letters, digits, dots, underscores, or hyphens',
			)
		}
		if (typeof execute !== 'function') throw new TypeError('Command execute must be a function')
		const descriptor = descriptorSnapshot(command.descriptor)
		if (descriptor.name !== name) throw new TypeError('Command and descriptor names must match')
		if (
			typeof descriptor.description !== 'string' ||
			!descriptor.description.trim() ||
			descriptor.description.length > 4_000
		) {
			throw new TypeError('Command description must contain 1-4000 characters')
		}
		const input = descriptor.inputSchema
		const root =
			input && typeof input.$ref === 'string' ? schemaReferences(input).chain(input).at(-1) : input
		if (root?.type !== 'object') {
			throw new TypeError('Command input must be an object schema')
		}
		const invoke: Command<I, O, Ctx>['execute'] = (candidate, ...context) =>
			Reflect.apply(execute, command, [candidate, ...context])
		return Object.freeze({
			name,
			descriptor,
			execute: invoke,
		})
	} catch (cause) {
		throw new CommandConfigError({ message: 'Invalid command configuration', cause })
	}
}

function descriptorSnapshot(descriptor: CommandDescriptor): CommandDescriptor {
	if (isStrictJsonSnapshot(descriptor)) return descriptor
	return markStrictJsonSnapshot(deepFreeze(cloneJsonValue(descriptor) as CommandDescriptor))
}
