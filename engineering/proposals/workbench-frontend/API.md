# Workbench 前端插件 API 提案

前端插件使用已有的 Pluxel 生命周期。页面作者在 `init()` 调用一次 `Workbench.publish(entries)`，提供入口位置和普通 React 元素。依赖从本地 Host 取得，组件用 props 接收业务接口。这里的签名是设计目标。当前发行用法见 [Workbench 扩展指南](../../../docs/workbench/index.md)。

## Vault 页面

`RuntimeManagementClient` 沿用现有客户端契约，由认证后的浏览器 Host 安装为会话级 Service。拟议的客户端入口同时导出可供 `ctx.service()` 使用的同名 token。

```tsx
import { BasePlugin, Plugin } from '@pluxel/core'
import { RuntimeManagementClient } from '@pluxel/services/management/client'
import { Workbench } from '@pluxel/workbench'
import { lazy } from 'react'

const VaultOverview = lazy(() => import('./ui/overview.tsx'))

@Plugin({ displayName: 'Vault administration' })
export class VaultAdminPlugin extends BasePlugin {
	override init() {
		const management = this.ctx.service(RuntimeManagementClient)
		this.ctx.service(Workbench).publish({
			overview: {
				placement: {
					kind: 'route',
					path: '/vault',
					title: 'Vault',
					icon: 'shield-lock',
					navigation: { label: 'Vault' },
				},
				render: () => <VaultOverview security={management.security} />,
			},
		})
	}
}
```

`VaultOverview` 是接收 `RuntimeSecurityClient` 的普通组件。它用 `security.readOverview()` 读取状态，用 `security.vault` 完成凭据操作。已有查询库直接调用这些方法。安全页也借用这个会话服务，Vault 的 UI 插件停用时，宿主访问状态仍然可查。 [现有 Management 客户端](../../../packages/services/src/management/web/client.ts) · [Vault 安全接口](../../../packages/services/src/management/web/security.ts)

`placement` 沿用 route、tab、panel 的运行时校验。工具链读取可静态解析的入口键和位置，`render({ params })` 在本地匹配参数后生成元素。Workbench 显示组件的加载与错误状态。路由和标签的链接使用这次发布返回的 `publication.link(key, params)`。布局保存入口地址与参数，恢复时按当前目录重新打开。

当前的 `workbench.view<Api>()`、每次打开的 factory、`createWorkbenchRenderer()` 和它的 query、mutation、watch 等包装从目标接口移除。Vault 启动只登记上面这一份页面贡献。后端沿用 Management 的业务授权和实现。

## 独立启停的业务能力

`PluginWithUI` 的事件能力需要随业务插件重启。服务端由原业务插件提供事件 API，通过认证会话向允许访问该节点的浏览器授予目标。浏览器的 `PluginWithUIClient` 是普通 Plugin，拥有从会话取得的 stub。下面是其启动时的取得操作。`openEvents` 是业务客户端使用认证会话取得事件能力的方法，使用已接纳的节点和 generation。

```ts
const events = await this.ctx.effects.acquire(
	async () => session.openEvents(node, generation),
	(stub) => stub[Symbol.dispose](),
)
```

该 provider 通过普通方法暴露 `snapshot()`、`watch()` 和写入操作，在 RPC 边界校验与消费传输结果。页面插件直接声明它的本地依赖。

```tsx
@Plugin()
export class PluginWithUIFrontend extends BasePlugin {
	constructor(private readonly events: PluginWithUIClient) {
		super()
	}

	override init() {
		this.ctx.service(Workbench).publish({
			events: {
				placement: { kind: 'tab', label: '事件', order: 20 },
				render: () => <EventsPage events={this.events} />,
			},
		})
	}
}
```

开两份事件页时，两页借用同一个本地 provider。每份文档用 `watch()` 取得自己的 `Disposable`，并负责释放。通过 Worksplit 的现有 hook 可以让清理计入该文档的关闭回执。

```tsx
import { useContent } from '@worksplit/react'
import { useEffect, useState } from 'react'

export function EventsPage({ events }: { events: PluginWithUIClient }) {
	const content = useContent()
	const [revision, setRevision] = useState<number>()

	useEffect(
		() =>
			content.runEffect(async ({ signal, defer }) => {
				const watch = await events.watch((next) => {
					if (!signal.aborted) setRevision(next)
				})
				defer(() => watch[Symbol.dispose]())
			}),
		[content, events],
	)

	return <p>事件版本 {revision ?? '等待更新'}</p>
}
```

服务端的 `watch()` 返回可释放的订阅 target。它持有业务监听和显式保留的 callback，最后一个订阅引用释放时清理。业务 provider 停用时，当前 generation 的 effects 也会结算这些监听，调用入口随之撤回。确有文档专属的任务或流时，页面显式调用业务方法取得该句柄，沿用同一个拥有和释放约定。 [现有事件业务](../../../projects/plugin-host/src/demo/PluginWithUI.ts) · [Worksplit 与 Cap’n Web 示例](../../../vendor/split-like-vscode/docs/resource-lifetimes.md#capn-web-example)

## 组合已有界面

Content 复用编译后的 Markdown 计划。交互槽通过同一个浏览器插件绑定本地读写函数，数据校验和授权仍由业务能力执行。跨插件放置页面时，消费方依赖提供方的浏览器 Plugin，使用其组件并显式传入自己维护的状态或操作。例如字体选择器从字体目录能力读取候选项，选择结果通过 props 交回当前消费插件。消费方在自己的 `Workbench.publish()` 中决定位置。任一必需依赖结束时，本地 Host 结算对应的页面贡献。 [现有 Content 与 Attachment 用法](../../../docs/workbench/composition.md)
