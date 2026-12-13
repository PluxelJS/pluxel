import { builtinModules } from 'node:module'
import type { Program } from 'oxc-parser'
import { collectImportSpecifiers, type CollectedImportSpecifier } from '../compiler/imports.ts'

export const builtins: Set<string> = new Set(
	builtinModules.flatMap((name) => [name, `node:${name}`]),
)

export function typeOnlyImportStarts(ast: Program): Set<number> {
	const erased = new Set<number>()
	for (const statement of ast.body) {
		if (
			statement.type !== 'ImportDeclaration' &&
			statement.type !== 'ExportNamedDeclaration' &&
			statement.type !== 'ExportAllDeclaration'
		)
			continue
		const module = statement as {
			source?: { start: number }
			importKind?: string
			exportKind?: string
			specifiers?: Array<{ importKind?: string; exportKind?: string }>
		}
		if (
			module.source &&
			(module.importKind === 'type' ||
				module.exportKind === 'type' ||
				(module.specifiers?.length &&
					module.specifiers.every(
						(item) => item.importKind === 'type' || item.exportKind === 'type',
					)))
		) {
			erased.add(module.source.start)
		}
	}
	return erased
}

export function collectNodeModuleImports(ast: Program): CollectedImportSpecifier[] {
	const erased = typeOnlyImportStarts(ast)
	return collectImportSpecifiers(ast).filter(
		({ start }) => start === undefined || !erased.has(start),
	)
}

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
