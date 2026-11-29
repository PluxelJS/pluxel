import type { MantineColorsTuple } from '@mantine/core'
import { createMantinePaletteFromSeed } from '../core/tonalPalette'

/** 颜色预设 - 使用 Material tonal palette 生成完整色阶 */
const ACCENT_PRESET_DEFINITIONS = [
	{
		key: 'graphite',
		color: '#5aa2ee',
	},
	{
		key: 'sage',
		color: '#7b907c',
	},
	{
		key: 'indigo',
		color: '#4f46e5',
	},
	{
		key: 'blue',
		color: '#3b82f6',
	},
	{
		key: 'cyan',
		color: '#06b6d4',
	},
	{
		key: 'teal',
		color: '#14b8a6',
	},
	{
		key: 'emerald',
		color: '#10b981',
	},
	{
		key: 'violet',
		color: '#8b5cf6',
	},
	{
		key: 'fuchsia',
		color: '#d946ef',
	},
	{
		key: 'rose',
		color: '#f43f5e',
	},
	{
		key: 'orange',
		color: '#f97316',
	},
	{
		key: 'amber',
		color: '#f59e0b',
	},
	{
		key: 'slate',
		color: '#64748b',
	},
	{
		key: 'zinc',
		color: '#71717a',
	},
] as const

export interface AccentPreset {
	key: (typeof ACCENT_PRESET_DEFINITIONS)[number]['key']
	/** 代表色，用于预览 */
	color: string
	/** 完整的 10 色阶调色板 */
	palette: MantineColorsTuple
}

export const ACCENT_PRESETS: AccentPreset[] = ACCENT_PRESET_DEFINITIONS.map((preset) =>
	Object.assign({}, preset, {
		palette: createMantinePaletteFromSeed(preset.color),
	}),
)
const ACCENT_PRESET_MAP = new Map<string, AccentPreset>(
	ACCENT_PRESETS.map((preset) => [preset.key, preset]),
)

/** 默认主题色 key */
export const DEFAULT_ACCENT_KEY = 'graphite'

/** 根据 key 获取颜色预设 */
export function getAccentPreset(key: string): AccentPreset {
	return ACCENT_PRESET_MAP.get(key) ?? ACCENT_PRESETS[0]
}

export function normalizeAccentKey(key: string | null | undefined): string {
	return typeof key === 'string' ? getAccentPreset(key).key : DEFAULT_ACCENT_KEY
}

/** localStorage key */
export const ACCENT_STORAGE_KEY = 'pluxel:theme:accent-color'
