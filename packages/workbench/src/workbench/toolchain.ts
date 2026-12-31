import { attachWorkbenchDefinitionIcons, type AnyWorkbenchDefinition } from './definition.ts'
import type { WorkbenchIconGlyphMap } from './icon-glyph.ts'

export const WORKBENCH_ICON_LOWERING_ABI_VERSION = 1

/** @internal Compiler-only icon glyph attachment for lowered `workbench.define()` calls. */
export function __attachWorkbenchIcons<Definition extends AnyWorkbenchDefinition>(
	definition: Definition,
	icons: WorkbenchIconGlyphMap,
): Definition {
	return attachWorkbenchDefinitionIcons(definition, icons)
}
