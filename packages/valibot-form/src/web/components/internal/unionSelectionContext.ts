import { createContext, type Context } from 'react'

/** A visible union branch establishes its discriminator before descendants edit. */
export const UnionSelectionContext: Context<(() => void) | undefined> = createContext<
	(() => void) | undefined
>(undefined)
