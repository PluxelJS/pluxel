import { builtinModules } from 'node:module'

// Explicit JS files take precedence over TypeScript sources with the same basename.
export const sourceExtensionAliases = {
	'.js': ['.js', '.ts', '.tsx'],
	'.jsx': ['.jsx', '.ts', '.tsx'],
	'.mjs': ['.mjs', '.mts'],
	'.cjs': ['.cjs', '.cts'],
}

export const builtins: Set<string> = new Set(
	builtinModules.flatMap((name) => [name, `node:${name}`]),
)

export function hasNativeMetadata(value: unknown): boolean {
	if (!value || typeof value !== 'object') return false
	const { napi, binary, gypfile } = value as Record<string, unknown>
	return Boolean((napi && typeof napi === 'object') || binary !== undefined || gypfile === true)
}

export function readPackageName(specifier: string): string | null {
	if (
		!specifier ||
		specifier.startsWith('.') ||
		specifier.startsWith('/') ||
		specifier.startsWith('#') ||
		specifier.includes(':')
	) {
		return null
	}
	const parts = specifier.split('/')
	return specifier.startsWith('@') && parts.length >= 2
		? `${parts[0]}/${parts[1]}`
		: parts[0] || null
}
