import { highlight } from 'fumadocs-core/highlight'
import { ConfigurationPlayground } from '../components/configuration-playground'
import { serviceTemplate } from '../components/configuration-playground-templates'

export default async function PlaygroundPage() {
	const initialHighlightedCode = await highlight(serviceTemplate, {
		defaultColor: false,
		lang: 'ts',
		themes: {
			light: 'vitesse-light',
			dark: 'vitesse-dark',
		},
	})

	return (
		<>
			<title>配置 Playground | Pluxel</title>
			<meta name="description" content="在浏览器中编写 Valibot schema，实时预览生成的配置表单。" />
			<div className="configuration-playground-page">
				<ConfigurationPlayground initialHighlightedCode={initialHighlightedCode} />
			</div>
		</>
	)
}
