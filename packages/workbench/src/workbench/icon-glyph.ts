import type { WorkbenchIcon } from './icon-names.ts'
import type { WorkbenchPlacement } from './entry-options.ts'

export const WORKBENCH_ICON_NAME_MAX_LENGTH = 64
export const WORKBENCH_ICON_NAME_PATTERN: RegExp = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
export const WORKBENCH_ICON_MAX_PATHS = 32
export const WORKBENCH_ICON_MAX_BYTES = 4_096
export const WORKBENCH_ICON_PATH_D_PATTERN: RegExp = /^[MmLlHhVvCcSsQqTtAaZz0-9.,\s+-]+$/

const UTF8_ENCODER = new TextEncoder()

export type WorkbenchIconPath = Readonly<{
	d: string
	fill?: 'currentColor'
	stroke?: 'none'
	opacity?: number
}>

/** Strict 24×24 Tabler outline glyph geometry. Custom viewBoxes are not permitted. */
export type WorkbenchIconGlyph = Readonly<{
	paths: readonly WorkbenchIconPath[]
}>

export type WorkbenchIconGlyphMap = Readonly<Record<string, WorkbenchIconGlyph>>

/**
 * Validates the runtime syntax of a canonical Tabler outline icon name.
 * Exact Tabler outline membership is enforced at compile time and by `pluxel lint`.
 */
export function parseWorkbenchIconName(value: unknown, label = 'icon'): WorkbenchIcon {
	if (
		typeof value !== 'string' ||
		value.length === 0 ||
		value.length > WORKBENCH_ICON_NAME_MAX_LENGTH ||
		!WORKBENCH_ICON_NAME_PATTERN.test(value)
	) {
		throw new TypeError(
			`[workbench] ${label} must be a canonical kebab-case Tabler outline icon name`,
		)
	}
	if (value.endsWith('-filled')) {
		throw new TypeError(
			`[workbench] ${label} "${value}" must be a Tabler outline icon (filled variants are not supported)`,
		)
	}
	return value as WorkbenchIcon
}

export function parseWorkbenchIconGlyph(input: unknown, label = 'icon glyph'): WorkbenchIconGlyph {
	if (!isPlainRecord(input)) {
		throw new TypeError(`[workbench] ${label} must be a plain record`)
	}
	for (const key of Object.keys(input)) {
		if (key !== 'paths') {
			throw new TypeError(`[workbench] ${label} includes unsupported field "${key}"`)
		}
	}

	if (!Array.isArray(input.paths)) {
		throw new TypeError(`[workbench] ${label}.paths must be an array`)
	}
	if (input.paths.length === 0) {
		throw new TypeError(`[workbench] ${label}.paths must not be empty`)
	}
	if (input.paths.length > WORKBENCH_ICON_MAX_PATHS) {
		throw new TypeError(
			`[workbench] ${label}.paths exceeds the maximum of ${WORKBENCH_ICON_MAX_PATHS} paths`,
		)
	}

	const paths = input.paths.map((item, index) =>
		parseWorkbenchIconPath(item, `${label}.paths[${index}]`),
	)

	const glyph: WorkbenchIconGlyph = Object.freeze({
		paths: Object.freeze(paths),
	})

	if (UTF8_ENCODER.encode(JSON.stringify(glyph)).byteLength > WORKBENCH_ICON_MAX_BYTES) {
		throw new TypeError(
			`[workbench] ${label} exceeds the maximum size of ${WORKBENCH_ICON_MAX_BYTES} bytes`,
		)
	}

	return glyph
}

export function parseWorkbenchIconGlyphMap(
	input: unknown,
	allowedNames?: ReadonlySet<string>,
	label = 'icons',
): WorkbenchIconGlyphMap {
	if (!isPlainRecord(input)) {
		throw new TypeError(`[workbench] ${label} must be a plain record`)
	}
	const output: Record<string, WorkbenchIconGlyph> = {}
	for (const [key, value] of Object.entries(input)) {
		const name = parseWorkbenchIconName(key, `${label} key`)
		if (allowedNames !== undefined && !allowedNames.has(name)) {
			throw new TypeError(`[workbench] ${label} includes unreferenced icon "${name}"`)
		}
		const glyph = parseWorkbenchIconGlyph(value, `${label}["${name}"]`)
		Object.defineProperty(output, name, {
			value: glyph,
			enumerable: true,
			configurable: false,
			writable: false,
		})
	}
	return Object.freeze(output)
}

export function collectPlacementIcons(
	placement: WorkbenchPlacement,
	into: Set<string> = new Set(),
): Set<string> {
	if (placement.icon !== undefined) into.add(placement.icon)
	if (placement.kind === 'tab' && placement.group?.icon !== undefined) {
		into.add(placement.group.icon)
	}
	if (placement.kind === 'route' && placement.navigation?.group?.icon !== undefined) {
		into.add(placement.navigation.group.icon)
	}
	return into
}

function parseWorkbenchIconPath(input: unknown, label: string): WorkbenchIconPath {
	if (!isPlainRecord(input)) {
		throw new TypeError(`[workbench] ${label} must be a plain record`)
	}
	for (const key of Object.keys(input)) {
		if (key !== 'd' && key !== 'fill' && key !== 'stroke' && key !== 'opacity') {
			throw new TypeError(`[workbench] ${label} includes unsupported field "${key}"`)
		}
	}
	if (
		typeof input.d !== 'string' ||
		input.d.length === 0 ||
		input.d.length > WORKBENCH_ICON_MAX_BYTES ||
		input.d.trim().length === 0 ||
		!WORKBENCH_ICON_PATH_D_PATTERN.test(input.d)
	) {
		throw new TypeError(`[workbench] ${label}.d must be a valid bounded SVG path string`)
	}
	let fill: 'currentColor' | undefined
	if (input.fill !== undefined) {
		if (input.fill !== 'currentColor') {
			throw new TypeError(`[workbench] ${label}.fill must be "currentColor"`)
		}
		fill = input.fill
	}
	let stroke: 'none' | undefined
	if (input.stroke !== undefined) {
		if (input.stroke !== 'none') {
			throw new TypeError(`[workbench] ${label}.stroke must be "none"`)
		}
		stroke = input.stroke
	}
	let opacity: number | undefined
	if (input.opacity !== undefined) {
		if (
			typeof input.opacity !== 'number' ||
			!Number.isFinite(input.opacity) ||
			input.opacity <= 0 ||
			input.opacity > 1
		) {
			throw new TypeError(`[workbench] ${label}.opacity must be a finite number in (0, 1]`)
		}
		opacity = input.opacity
	}
	return Object.freeze({
		d: input.d,
		...(fill === undefined ? {} : { fill }),
		...(stroke === undefined ? {} : { stroke }),
		...(opacity === undefined ? {} : { opacity }),
	})
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return false
	const prototype = Object.getPrototypeOf(value)
	return prototype === Object.prototype || prototype === null
}
