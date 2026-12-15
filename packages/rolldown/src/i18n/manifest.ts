import { readdir } from 'node:fs/promises'
import { dirname, resolve } from 'pathe'
import type { ManifestIssue } from '../cli/manifest-issues'

export const PLUXEL_PARAGLIDE_SETTINGS = 'project.inlang/settings.json'
export const PLUXEL_PARAGLIDE_OUTDIR = '.pluxel/i18n'

export const paraglideImports: {
	readonly '#i18n': `./${typeof PLUXEL_PARAGLIDE_OUTDIR}/index.js`
	readonly '#i18n/messages': `./${typeof PLUXEL_PARAGLIDE_OUTDIR}/messages.js`
} = {
	'#i18n': `./${PLUXEL_PARAGLIDE_OUTDIR}/index.js`,
	'#i18n/messages': `./${PLUXEL_PARAGLIDE_OUTDIR}/messages.js`,
} as const

export class ParaglideManifestError extends Error {
	override readonly name = 'ParaglideManifestError'
	readonly code = 'paraglide_manifest'
}

export function isPluxelParaglideImport(specifier: string): boolean {
	return specifier === '#i18n' || specifier.startsWith('#i18n/')
}

export function paraglideImportIssue(specifier: string): string | undefined {
	if (isPluxelParaglideImport(specifier) && !Object.hasOwn(paraglideImports, specifier)) {
		return `Unsupported i18n import ${JSON.stringify(specifier)}. Use #i18n or #i18n/messages.`
	}
	return undefined
}

export function isParaglideConfigName(name: string): boolean {
	return name.startsWith('paraglide.config.')
}

export async function readParaglideManifestIssues(
	root: string,
	imports: unknown,
	usesI18n: boolean,
): Promise<ManifestIssue[]> {
	const settings = resolve(root, PLUXEL_PARAGLIDE_SETTINGS)
	const projectDir = dirname(settings)
	const entries = await readdir(projectDir).catch((error: NodeJS.ErrnoException): string[] => {
		if (error.code !== 'ENOENT') throw error
		return []
	})
	const issues: ManifestIssue[] = entries
		.filter(isParaglideConfigName)
		.sort()
		.map((name) => ({
			message: `Unsupported Paraglide configuration ${resolve(projectDir, name)}. Remove the file to use the Pluxel compiler settings.`,
		}))
	const mappings =
		imports && typeof imports === 'object' && !Array.isArray(imports)
			? (imports as Record<string, unknown>)
			: undefined
	const reserved = Object.keys(mappings ?? {})
		.filter(isPluxelParaglideImport)
		.sort()
	if (!entries.includes('settings.json')) {
		if (usesI18n) issues.push({ message: `Missing ${settings} for #i18n imports.` })
		for (const key of reserved) {
			issues.push({
				message: `Missing ${settings} for imports[${JSON.stringify(key)}]. Add the project or remove this mapping.`,
				...(!usesI18n && { edit: { path: ['imports', key] } }),
			})
		}
		return issues
	}
	if (imports !== undefined && !mappings) {
		issues.push({
			message: 'imports: expected an object with the standard #i18n and #i18n/messages mappings.',
			edit: { path: ['imports'], value: paraglideImports },
		})
		return issues
	}
	for (const [key, target] of Object.entries(paraglideImports)) {
		if (mappings?.[key] === target) continue
		issues.push({
			message: `imports[${JSON.stringify(key)}]: expected ${JSON.stringify(target)}, found ${JSON.stringify(mappings?.[key]) ?? '<missing>'}.`,
			edit: { path: ['imports', key], value: target },
		})
	}
	for (const key of reserved) {
		if (Object.hasOwn(paraglideImports, key)) continue
		issues.push({
			message: `imports[${JSON.stringify(key)}]: only #i18n and #i18n/messages are supported.`,
			edit: { path: ['imports', key] },
		})
	}
	return issues
}
