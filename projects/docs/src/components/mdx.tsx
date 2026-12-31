import type { MDXComponents } from 'mdx/types'
import * as Twoslash from 'fumadocs-twoslash/ui'
import { TypeTable } from 'fumadocs-ui/components/type-table'
import defaultMdxComponents from 'fumadocs-ui/mdx'
import { ConfigurationExampleLayout } from './configuration-example-layout'
import { ConfigurationPreviewLoader } from './configuration-preview-loader'
import { PackageInstall } from './package-install'

export function getMDXComponents(components?: MDXComponents) {
	return {
		...defaultMdxComponents,
		...Twoslash,
		ConfigurationExampleLayout,
		ConfigurationPreviewLoader,
		PackageInstall,
		TypeTable,
		...components,
	} satisfies MDXComponents
}

export const useMDXComponents = getMDXComponents

export default getMDXComponents()

declare global {
	type MDXProvidedComponents = ReturnType<typeof getMDXComponents>
}
