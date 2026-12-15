export type LocalizedText = string | Readonly<Record<string, string>> | ((locale: string) => string)

export type FormBuiltInLocale = 'zh-CN' | 'en'

export type ExtractFormFieldsOptions = Readonly<{
	locale?: string
}>

function normalizeLocaleTag(tag: string): string {
	return tag.trim().replaceAll('_', '-').toLowerCase()
}

/** Resolve a BCP-47 locale tag to a built-in UI locale, defaulting to `'zh-CN'`. */
export function resolveFormLocale(locale?: string): FormBuiltInLocale {
	if (!locale) return 'zh-CN'
	const normalized = normalizeLocaleTag(locale)
	if (!normalized || normalized === 'zh' || normalized.startsWith('zh-')) return 'zh-CN'
	return 'en'
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return false
	const proto = Object.getPrototypeOf(value)
	return proto === Object.prototype || proto === null
}

/** Resolve a static string, locale map, or locale resolver into a portable plain string. */
export function resolveLocalizedText(
	value: unknown,
	locale?: string,
	path = 'text',
): string | undefined {
	if (value === undefined) return undefined
	if (typeof value === 'string') return value
	if (typeof value === 'function') {
		const resolved = (value as (locale: string) => unknown)(locale ?? 'en')
		if (typeof resolved !== 'string') {
			throw new TypeError(`${path} resolver must return a string`)
		}
		return resolved
	}
	if (!isPlainRecord(value)) {
		throw new TypeError(`${path} must be a string, locale map, or locale resolver`)
	}
	const entries = Object.entries(value)
	if (entries.length === 0) {
		throw new TypeError(`${path} locale map must not be empty`)
	}
	for (const [key, entry] of entries) {
		if (typeof entry !== 'string') {
			throw new TypeError(`${path}[${JSON.stringify(key)}] must be a string`)
		}
	}
	const byNormalized = new Map<string, string>()
	for (const [key, entry] of entries) {
		byNormalized.set(normalizeLocaleTag(key), entry as string)
	}
	const candidates: string[] = []
	if (locale) {
		const normalized = normalizeLocaleTag(locale)
		if (normalized) {
			candidates.push(normalized)
			const parts = normalized.split('-')
			for (let len = parts.length - 1; len >= 1; len--) {
				candidates.push(parts.slice(0, len).join('-'))
			}
		}
	}
	candidates.push('en', 'zh-cn')
	for (const candidate of candidates) {
		const hit = byNormalized.get(candidate)
		if (hit !== undefined) return hit
	}
	return entries[0]![1] as string
}
