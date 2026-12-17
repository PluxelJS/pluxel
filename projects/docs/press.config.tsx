import { mcpPlugin } from '@fumapress/ai'
import { zhCN } from '@fumapress/language/zh-cn'
import { ChangelogIndexView, changelogPlugin } from '@fumapress/tegami'
import { changelogMetaSchema, changelogPageSchema } from '@fumapress/tegami/schema'
import { defineTranslations } from 'fumadocs-core/i18n'
import { lucideIconsPlugin } from 'fumadocs-core/source/plugins/lucide-icons'
import { defineDocs } from 'fumadocs-mdx/macro'
import { HomeLayout } from 'fumadocs-ui/layouts/home'
import { createPress, recommendedPreset, selectTreeRoot } from 'fumapress'
import { linkValidationPlugin } from 'fumapress/plugins/link-validation'
import { metaSchema, pageSchema } from 'fumapress/schema'
import { BookOpen, FlaskConical, History, PanelsTopLeft, Store } from 'lucide-react'
import { fileURLToPath } from 'node:url'
import { generateOgImage } from './src/components/og-image'

const docs = defineDocs({
	dir: '../../docs',
	docs: {
		async: true,
		lastModified: true,
		postprocess: {
			includeProcessedMarkdown: true,
		},
		schema: pageSchema,
	},
	meta: {
		schema: metaSchema,
	},
})

const changelog = defineDocs({
	dir: 'content/changelog',
	docs: {
		async: true,
		lastModified: true,
		postprocess: {
			includeProcessedMarkdown: true,
		},
		schema: changelogPageSchema,
	},
	meta: {
		schema: changelogMetaSchema,
	},
})

const docsProjectRoot = fileURLToPath(new URL('.', import.meta.url))

const content = {
	docs: docs.toFumadocsSource({ baseDir: 'docs' }),
	changelog: changelog.toFumadocsSource({ baseDir: 'changelog' }),
}

const translations = defineTranslations().preset(zhCN())

const app = createPress(content, {
	loaderPlugins: [lucideIconsPlugin()],
})
	.plugins(
		linkValidationPlugin(),
		mcpPlugin(),
		changelogPlugin({
			source: 'changelog',
		}),
	)
	.config({
		preset: recommendedPreset({
			ogImage: {
				getImage(page) {
					return generateOgImage({ ...page.data, site: this.siteConfig.name })
				},
			},
		}),
		site: {
			baseUrl: 'https://www.pluxel.dev',
			git: {
				branch: 'main',
				repo: 'pluxel',
				// The MDX adapter reports source paths from this project directory even
				// though the canonical content directory lives at the repository root.
				rootDir: docsProjectRoot,
				user: 'PluxelJS',
			},
			name: 'www.pluxel.dev',
		},
		ui: {
			layoutProps: {
				links: [
					{
						text: (
							<span className="inline-flex items-center gap-2">
								<BookOpen aria-hidden="true" className="size-4 shrink-0" />
								文档
							</span>
						),
						url: '/docs',
						active: 'nested-url',
					},
					{
						text: (
							<span className="inline-flex items-center gap-2">
								<Store aria-hidden="true" className="size-4 shrink-0" />
								插件市场
							</span>
						),
						url: '/market',
						active: 'nested-url',
					},
					{
						text: (
							<span className="inline-flex items-center gap-2">
								<History aria-hidden="true" className="size-4 shrink-0" />
								更新日志
							</span>
						),
						url: '/changelog',
					},
					{
						text: (
							<span className="inline-flex items-center gap-2">
								<FlaskConical aria-hidden="true" className="size-4 shrink-0" />
								配置 Playground
							</span>
						),
						url: '/playground',
						active: 'nested-url',
					},
					{
						text: (
							<span className="inline-flex items-center gap-2">
								<PanelsTopLeft aria-hidden="true" className="size-4 shrink-0" />
								Examples
							</span>
						),
						url: '/examples',
						active: 'nested-url',
					},
				],
				nav: {
					title: 'Pluxel',
				},
			},
			renderPage(props) {
				switch (props.type) {
					case 'docs':
						return props.renderDefault({
							layout: 'notebook',
							layoutProps: {
								tree: selectTreeRoot(props.layoutProps.tree, 'docs'),
							},
						})
					case 'changelog.index': {
						const { tree: _, ...homeLayoutProps } = props.layoutProps
						return (
							<HomeLayout {...homeLayoutProps}>
								<div className="flex flex-col w-full max-w-[1400px] flex-1 px-4 py-6 mx-auto">
									<ChangelogIndexView
										description="查看 Pluxel 各个 package 的版本更新与发布说明。"
										entries={props.entries}
										heading="更新日志"
									/>
								</div>
							</HomeLayout>
						)
					}
					default:
						return props.renderDefault()
				}
			},
			translations,
		},
	})

export default app
