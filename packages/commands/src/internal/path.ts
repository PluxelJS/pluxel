import { CommandConfigError } from '../failures'

const segmentPattern = /^[A-Za-z0-9_-]+$/
const maxPathLength = 256

export function assertCommandSegment(value: string): void {
	if (typeof value !== 'string' || value.length === 0 || !segmentPattern.test(value)) {
		throw new CommandConfigError({
			message:
				'Invalid command tree key ' +
				JSON.stringify(value) +
				'. Use letters, digits, underscores or hyphens.',
		})
	}
}

export function assertCommandPath(path: unknown): asserts path is string {
	if (typeof path !== 'string' || path.length === 0 || path.length > maxPathLength) {
		throw new TypeError('Expected a nonempty dotted command path')
	}
	const segments = path.split('.')
	for (const segment of segments) {
		if (!segmentPattern.test(segment)) {
			throw new TypeError(
				'Invalid command path ' +
					JSON.stringify(path) +
					'. Segments must use letters, digits, underscores or hyphens.',
			)
		}
	}
}

export function splitCommandPath(path: string): readonly string[] {
	assertCommandPath(path)
	return path.split('.')
}
