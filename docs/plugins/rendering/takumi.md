---
title: Takumi JSX / HTML 图片渲染
description: 使用原生 Takumi API 或共享 Worker，将 JSX、HTML 与 node tree 渲染为图片、SVG 和动画。
---

`@pluxel/plugin-takumi` 将 [Takumi](https://takumi.kane.tw/docs/) 渲染引擎接入插件系统。它支持将 React JSX、HTML 字符串或 Takumi Node Tree 渲染为 PNG/WebP 图片、SVG 矢量图或动图，且内置了基于 Worker 线程池的高效离线渲染支持。

核心 API 提供两种执行方式：

| 渲染目标   | 主线程直接渲染              | 线程池异步渲染（推荐）              | 输出格式                |
| :--------- | :-------------------------- | :---------------------------------- | :---------------------- |
| 位图图片   | `render(input, options)`    | `renderInWorker(input, options)`    | `Buffer` / `Uint8Array` |
| SVG 矢量图 | `renderSvg(input, options)` | `renderSvgInWorker(input, options)` | `string` (SVG)          |
| 动图序列   | `renderAnimation(options)`  | `renderAnimationInWorker(options)`  | `Buffer` / `Uint8Array` |

## 安装与装配

在工作区中添加依赖：

```sh
vp exec pluxel pncat add @pluxel/plugin-takumi
```

在插件中注入并渲染一张社交媒体卡片：

```ts
import { BasePlugin, Plugin } from '@pluxel/core'
import { TakumiPlugin } from '@pluxel/plugin-takumi'

@Plugin()
export class SocialCardsPlugin extends BasePlugin {
	constructor(private readonly takumi: TakumiPlugin) {
		super()
	}

	renderCard(title: string, signal?: AbortSignal) {
		return this.takumi.renderInWorker(
			{
				type: 'container',
				style: {
					display: 'flex',
					width: '100%',
					height: '100%',
					alignItems: 'center',
					justifyContent: 'center',
					backgroundColor: '#1d4ed8',
					color: 'white',
				},
				children: [{ type: 'text', text: title, style: { fontSize: 64 } }],
			},
			{ width: 1200, height: 630, format: 'webp', quality: 88, signal },
		)
	}
}
```

- 生成结果直接为 WebP 图片二进制数据，可直接写入文件或作为 HTTP 响应发送。

## 使用 HTML 字符串在 Worker 中渲染

调用方可以直接传入带 CSS 的 HTML 模板：

```ts no-twoslash
const png = await this.takumi.renderInWorker('<h1 class="title">项目运营周报</h1>', {
	width: 1200,
	height: 630,
	css: '.title { font-size: 72px; color: #0f766e; }',
	fonts: [{ name: 'Report Sans', data: fontBytes }],
	format: 'png',
	signal,
})
```

`renderInWorker` 内部会自动使用宿主的共享 Worker 线程池，避免 HTML 解析与 CSS 计算阻塞应用主线程。

## 零 React 的 Takumi JSX Runtime 与 HeroUI v3（`@pluxel/plugin-takumi/heroui`）

`@pluxel/plugin-takumi` 内置了零 React 依赖的自定义 JSX 运行时（`./jsx-runtime` 与 `./jsx-dev-runtime`）和基于 `@heroui/styles` 构建期编译的设计系统（`./heroui`）：

- **直接编译为 Takumi `Node` 树**：在模板文件顶部写 `/** @jsxImportSource @pluxel/plugin-takumi */`，TSX 同步直出可跨线程的纯 JSON `Node`（容器、文本、图片、内联 SVG），跳过 React VDOM 与 `fromJsx()`，也无需安装 `react` 或专用 Vite 插件。
- **零样板共享 Worker 渲染**：`renderHeroUi(takumi, element, options)` 自动注入编译好的 HeroUI v3 样式表（`HEROUI_CSS`）、按 `devicePixelRatio` 换算逻辑宽度、默认禁用隐式外网抓图（`allowRemote: false`）与离线字体 Emoji（`emoji: 'from-font'`），直接复用宿主共享 Worker 线程池与热字体缓存。
- **实用主义与 WCAG AA 对比度校准**：`HeroUiRoot` 默认 `bleed` 零死边画布；内置 `adaptiveTint` / `adaptiveAccent` / `adaptiveSolidBadge` / `contrastRatio` 保证暗/亮双色模式与任意外部十六进制色均达到 WCAG AA+ 对比度。

### 1. 用零 React TSX 自由编写领域卡片并在 Worker 中渲染

```tsx no-twoslash
/** @jsxImportSource @pluxel/plugin-takumi */
import { HeroUiRoot, KpiRail, ScoreTile, TagList, renderHeroUi } from '@pluxel/plugin-takumi/heroui'

const card = (
	<HeroUiRoot theme="dark" brandColor="#3178c6">
		<div className="w-full flex items-stretch p-4 gap-3.5">
			<ScoreTile value="9.8" label="CRITICAL" color="#dc2626" />
			<div className="flex flex-col gap-1.5 min-w-0 flex-1">
				<div className="font-bold text-foreground" style={{ fontSize: 17 }}>
					项目周报 · 核心指标
				</div>
				<TagList tags={[{ label: 'TypeScript', color: '#3178c6' }, 'MIT']} theme="dark" />
			</div>
			<KpiRail items={[{ icon: 'star', label: 'Stars', value: '144k', color: '#eab308' }]} />
		</div>
	</HeroUiRoot>
)

const png = await renderHeroUi(this.takumi, card, { width: 560, fonts, signal })
```

### 2. 纯数据快捷预设（无需写 TSX）

简单场景可直接调用 `renderHeroUiPreset` / `renderHeroUiPresetSvg` 渲染 `post` / `media` / `record` 三类开箱预设：

```ts no-twoslash
import { renderHeroUiPreset } from '@pluxel/plugin-takumi/heroui'

const png = await renderHeroUiPreset(
	this.takumi,
	{
		preset: 'post',
		layout: 'feed',
		brand: { name: 'X', color: '#1d9bf0' },
		author: { name: 'Pluxel', handle: '@pluxel', verified: 'blue' },
		body: '零 React Takumi JSX Runtime 与 HeroUI v3 积木已内置于 @pluxel/plugin-takumi。',
		metrics: [
			{ icon: 'heart', value: '1.2K' },
			{ icon: 'comment', value: '84' },
		],
	},
	{ theme: 'dark', fonts, images: { sources, allowRemote: false }, signal },
)
```

## 字体与图片资源管理

### 字体注册

Takumi 渲染中文或自定义字体时，需传入对应的字体字节：

```ts no-twoslash
import { readFile } from 'node:fs/promises'

const fontData = await readFile(new URL('./assets/BrandSans.woff2', import.meta.url))

const image = await this.takumi.render('<h1 class="title">Pluxel</h1>', {
	width: 1200,
	height: 630,
	fonts: [{ name: 'Brand Sans', data: fontData }],
	css: '.title { font-family: "Brand Sans"; font-size: 72px; }',
})
```

宿主安装了 `FontsPlugin` 时，先通过 `portableFonts` 获取可移植字体清单，再用 `readPortableFont(id)` 读取部署、上传或程序注册的字体。只经系统发现的字体没有可读字节。

### 多次渲染同一组字体

调用 `prepareWorkerFonts` 一次即可将字体复制到私有共享内存，并计算内容摘要。随后把原句柄传给三个 Worker 方法或 HeroUI 的 `fonts` 选项，避免逐次复制和重新计算摘要。以下示例按顺序生成两张图。

```ts no-twoslash
import { prepareWorkerFonts } from '@pluxel/plugin-takumi'

const fonts = await prepareWorkerFonts([{ data: fontData, generic: 'sans-serif' }], signal)
const options = { width: 800, height: 400, fonts, signal }
const first = await this.takumi.renderInWorker('<div>本周概览</div>', options)
const second = await this.takumi.renderInWorker('<div>下周安排</div>', options)
```

- 准备期间保持输入不变。每组最多 64 MiB，超出时抛出 `RangeError`。取消信号在开始与分片之间生效。
- `WorkerFontSet` 暴露只读的 `size` 和 `byteLength`。在当前 JS 环境内按字体提供者和 `portableFonts.revision` 保留原句柄。版本变化时重新准备，释放旧引用。不要复制句柄或把它写入持久化状态。
- 一次性渲染可直接传入字体数组。原生 `render`、`renderSvg` 和 `renderAnimation` 继续使用 Takumi 自己的参数。

### 提前初始化渲染器

如果首张图片需要尽快返回，可以在应用准备好字体后显式调用 `prepareRenderer`。它与后续渲染共用同一个 Worker 任务，提前加载任务模块、创建原生 Renderer 并注册常规字体。它不绘制图片，也不提前请求远程资源。

```ts no-twoslash
const fonts = await prepareWorkerFonts([{ data: fontData, name: 'Brand Sans' }], signal)
await this.takumi.prepareRenderer({ fonts, signal })
// 收到业务请求后复用同一字体句柄。
const png = await this.takumi.renderInWorker(html, { width: 800, height: 400, fonts, signal })
```

- 默认字体可直接用 `await this.takumi.prepareRenderer()`。传入自定义字体时使用 `prepareWorkerFonts` 返回的原句柄。
- 普通字体注册失败时，准备操作会拒绝。带 `unicodeRange` 的子集在渲染对应文本时按需加载。
- 单次调用只准备一个共享 Worker。再次命中同一线程和字体集时会复用已有资源。线程退出、缓存淘汰或调度到其他线程时，后续渲染会自行初始化。
- 不调用此方法也可直接渲染。插件不会在启动时自动创建 Worker 或预加载字体。

### 图片加载

图片可以通过 URL 远程加载，或直接提供已下载的二进制数据：

```ts no-twoslash
await this.takumi.render('<img src="https://assets.example.com/logo.png">', {
	width: 1200,
	height: 630,
	images: [{ src: 'https://assets.example.com/logo.png', data: logoBytes }],
	signal,
})
```

## 渲染缓存与资源回收

- Takumi 底层会自动复用字形缓存、图片解码与解析后的 CSS 规则。
- `AbortSignal` 可撤销排队任务。运行中取消会终止对应 Worker，返回的 Promise 等待线程退出。已经开始的原生计算可能延迟退出。
- 插件卸载或重载时，该插件提交的所有在途渲染任务都会被自动取消。
