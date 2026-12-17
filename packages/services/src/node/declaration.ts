const NODE_MODULE_DECLARATION = Symbol.for('pluxel:node-module-declaration')

declare const nodeModuleBrand: unique symbol

/** A separately-built Node ESM entry owned by the declaring source module. */
export type NodeModuleDeclaration = Readonly<{ [nodeModuleBrand]: true }>

/** Owner cleanup invoked at most once by runtime after a successful setup is replaced or stopped. */
export type NodeModuleCleanup = () => void | Promise<void>

/**
 * Stages one built module URL. A returned cleanup remains active until replacement or owner stop.
 */
export type NodeModuleSetup = (
	url: URL,
) => void | NodeModuleCleanup | Promise<void | NodeModuleCleanup>

/** Input options for `defineNodeModule()` and `defineWorkerTask()`. */
export type NodeModuleInput = Readonly<{
	moduleUrl: string | URL
	entry: string
}>

type NodeModuleDescriptor = Readonly<{
	moduleUrl: string
	entryPath: string
	artifactKey?: string
}>

/** Declare a Node ESM source entry for `ctx.service(NodeModules).use()`. */
export function defineNodeModule(input: NodeModuleInput): NodeModuleDeclaration {
	return createNodeModuleDeclaration(input, arguments[1], 'defineNodeModule')
}

/** @internal Shared declaration representation used by specialized Node artifact capabilities. */
export function createNodeModuleDeclaration(
	input: NodeModuleInput,
	loweredArtifactKey: unknown,
	declarationName: 'defineNodeModule' | 'defineWorkerTask',
): NodeModuleDeclaration {
	if (
		!input ||
		typeof input !== 'object' ||
		Array.isArray(input) ||
		![Object.prototype, null].includes(Object.getPrototypeOf(input))
	) {
		throw new TypeError(
			`[pluxel/runtime] ${declarationName}(): requires an options object { moduleUrl, entry }`,
		)
	}
	for (const key of Reflect.ownKeys(input)) {
		if (key !== 'moduleUrl' && key !== 'entry') {
			throw new TypeError(
				`[pluxel/runtime] ${declarationName}(): unexpected option field "${String(key)}"`,
			)
		}
	}
	const { moduleUrl, entry } = input
	if (typeof moduleUrl !== 'string' && !(moduleUrl instanceof URL)) {
		throw new TypeError(`[pluxel/runtime] ${declarationName}(): module URL is required`)
	}
	const normalizedModuleUrl = String(moduleUrl)
	const normalizedEntryPath = typeof entry === 'string' ? entry.trim() : ''
	if (!normalizedModuleUrl) {
		throw new Error(`[pluxel/runtime] ${declarationName}(): module URL is required`)
	}
	if (!normalizedEntryPath) {
		throw new Error(`[pluxel/runtime] ${declarationName}(): entry path is required`)
	}
	const parsed = new URL(normalizedModuleUrl)
	if (parsed.protocol !== 'file:') {
		throw new Error(`[pluxel/runtime] ${declarationName}(): module URL must use the file protocol`)
	}
	const artifactKey = readLoweredArtifactKey(loweredArtifactKey)
	return Object.freeze({
		[NODE_MODULE_DECLARATION]: Object.freeze({
			moduleUrl: parsed.href,
			entryPath: normalizedEntryPath,
			...(artifactKey ? { artifactKey } : {}),
		} satisfies NodeModuleDescriptor),
	}) as unknown as NodeModuleDeclaration
}

/** @internal Toolchain/runtime bridge; not exported from the author entry. */
export function readNodeModuleDeclaration(
	declaration: NodeModuleDeclaration,
): NodeModuleDescriptor {
	const value = (declaration as unknown as Record<PropertyKey, unknown>)[NODE_MODULE_DECLARATION]
	if (!value || typeof value !== 'object') {
		throw new TypeError('[pluxel/runtime] invalid Node module declaration')
	}
	return value as NodeModuleDescriptor
}

function readLoweredArtifactKey(value: unknown): string | undefined {
	if (typeof value !== 'string') return undefined
	const normalized = value.trim()
	return normalized || undefined
}
