import { IconApps } from '@tabler/icons-react'
import type { WorkbenchIcon } from '@pluxel/workbench'
import type { WorkbenchIconGlyphMap } from '@pluxel/workbench/client'
import { createContext, useContext, type ReactNode } from 'react'

const TABLER_VIEWBOX = '0 0 24 24'

const WorkbenchIconsContext = createContext<WorkbenchIconGlyphMap | undefined>(undefined)

export function WorkbenchIconsProvider({
	icons,
	children,
}: {
	icons: WorkbenchIconGlyphMap | undefined
	children: ReactNode
}) {
	return <WorkbenchIconsContext.Provider value={icons}>{children}</WorkbenchIconsContext.Provider>
}

export function WorkbenchEntryIcon({
	icon,
	icons,
	size = 20,
}: {
	icon?: WorkbenchIcon
	icons?: WorkbenchIconGlyphMap
	size?: number
}) {
	const contextIcons = useContext(WorkbenchIconsContext)
	const glyph = icon
		? ((icons && Object.hasOwn(icons, icon) ? icons[icon] : undefined) ??
			(contextIcons && Object.hasOwn(contextIcons, icon) ? contextIcons[icon] : undefined))
		: undefined
	if (!glyph) {
		return <IconApps size={size} stroke={1.7} aria-hidden />
	}
	return (
		<svg
			xmlns="http://www.w3.org/2000/svg"
			viewBox={TABLER_VIEWBOX}
			width={size}
			height={size}
			fill="none"
			stroke="currentColor"
			strokeWidth={1.7}
			strokeLinecap="round"
			strokeLinejoin="round"
			aria-hidden="true"
		>
			{glyph.paths.map((path, index) => (
				<path key={index} d={path.d} fill={path.fill} stroke={path.stroke} opacity={path.opacity} />
			))}
		</svg>
	)
}
