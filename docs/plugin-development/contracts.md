---
title: 契约、数据与资源
description: 区分本地插件方法、RPC 传输数据与远程资源引用，规范接口契约与生命周期归属。
---

在设计插件公开接口或 Workbench 扩展视图时，首要的是区分两类返回值：

- **纯数据（Data / Snapshot）**：只包含业务快照或操作回执，通常可以安全序列化、缓存并渲染在界面上；
- **资源能力（Capability / Resource Handle）**：代表一个可被调用的远程对象、事件订阅或长任务句柄，具有明确的生命周期和释放责任。

## 选择调用边界

| 调用场景                       | 通信机制                                                                                                             | 核心关注点                                           |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| 宿主内插件之间互相调用         | 构造函数依赖注入，直接调用领域方法                                                                                   | 强类型实例、插件重启时代理视图自动失效               |
| Workbench 前端调用插件         | 基于 Cap'n Web 的 RPC Target 接口                                                                                    | 输入参数校验、权限鉴权、页面关闭时自动清理           |
| 外部客户端调用已导出的业务命令 | 编译传输无关 `CommandGateway`，经 Cap’n Web 单 `invoke(path, input)`（可选 `catalog` 拉取清单与 `.d.ts`）或 MCP 调用 | 端点绑定调用身份，按已公开的输入输出 schema 传递数据 |
| 外部客户端访问自定义 API       | HTTP 路由（Elysia）或 WebSocket 通道                                                                                 | 应用定义认证、响应与错误契约                         |

同一 Host 的插件可以直接调用领域方法并保留原生返回值。业务命令按输出 schema 交付 JSON，Workbench 的页面 API 也需要为跨进程传输选择可交付的数据或资源。[业务命令契约](./commands.md#在-host-发布业务命令)

## 只导入插件契约

[权限声明](../plugins/permissions.md#在业务方法中裁决)和[命令树](./commands.md#在-host-发布业务命令)只需要插件的定义地址。用模块顶层、未导出的 `const ReportsRef = definePluginRef<Reports>()` 绑定归属。同文件可以在类声明前定义契约，跨文件用 `import type { Reports } from './index'`。编译器生成地址，声明本身不会安装、启动插件或建立构造函数依赖。提供方在初始化时登记，Host 提交后才能使用对应的已发布能力。

**运行时加载哪些模块取决于导入入口及其静态依赖。** 原生 ESM 从包根导入一个值时，也会求值根入口导入和再导出的实现模块。仅改用 Ref 无法隔离这条加载路径。

- 只需要类型时，使用 `import type`。需要动作、维度或命令对象时，直接从契约模块导入值。
- 同一项目可以用相对路径。跨包使用时，把契约模块加入 `pack.entry`，并在 `package.json` 的 `exports` 中公开[对应子路径](../development/plugin-package.md#公开契约子路径)。按需选择 `./permissions` 和 `./commands`，总是一起使用时也可以共用 `./contracts`。这些名称没有特殊编译语义。
- 保持契约的依赖方向。实现可以导入并再导出同一份契约。契约依赖的 schema、领域错误和文案也要能独立加载。避免经聚合入口把实现引回来，也不要重新创建一份同名命令规格。

```ts no-twoslash
import { reportPerms } from '@example/reports/permissions'
import { reportCommands } from '@example/reports/commands'
```

契约模块仍会加载所需的框架库、构造对象并校验声明。用[独立进程测试](./testing.md#验证构建后的契约入口)核对实际加载的模块和再导出对象的身份。

### 声明数据的所有权

命令规格、命令树、权限表和表项使用普通对象或空原型对象，字段用可枚举的自有数据属性。数组按顺序提供每一项。getter、setter、隐藏字段和稀疏数组会在声明时触发错误。声明函数保留自己需要的数据快照，调用方仍可修改传入的对象。TypeBox 元数据、编解码函数、领域错误类、可信上下文键和权限本地化函数各自保留其语义。回调捕获的外部状态仍由作者管理。

### 热更新后哪些引用还能用

| 持有的对象                    | 表达的身份                 | 提供方重启或重新发布后                                                      |
| ----------------------------- | -------------------------- | --------------------------------------------------------------------------- |
| `PluginRef`                   | 静态插件定义               | 地址相同即可继续引用，不持有运行实例                                        |
| `Perm.Action`                 | 插件定义和动作名           | 重新裁决时查当前目录，未登记的动作被拒绝。已有的 `Perm.Access` 视图可能失效 |
| `CommandDef`                  | 插件定义、命令名和规格对象 | 同一规格可重新绑定。换了规格时，旧定义调用返回 `PublicationGoneError`       |
| `CommandAddress`              | 插件定义和命令名           | 每次按地址查当前登记，允许规格变化                                          |
| `capture()` 的成功值          | 一次具体的命令登记         | 撤回即失效，即使新旧规格相同也要重新选择                                    |
| Workbench 的 `publish()` 句柄 | 当前节点的一次发布         | 撤回后句柄失效。已经生成的链接在打开时按当前目录重新核对                    |

需要跨越审批或等待过程执行命令时，先[捕获选中的登记](./commands.md#延后执行选中的命令)。权限视图的有效期见[权限指南](../plugins/permissions.md)，页面链接见[向中心插件注册来源](../workbench/composition.md#向中心插件注册来源)。

## 第三方库的版本边界

把第三方运行时对象交给宿主时，由接收能力决定兼容版本。使用宿主 Elysia application 的插件遵守 [HTTP 依赖声明](./http.md)，向 Workbench 发布 `RpcTarget` 的插件遵守 [Workbench 发布与版本准入](https://github.com/PluxelJS/pluxel/blob/main/engineering/WORKBENCH.md#definition-与-publication)。作者直接从 `elysia`、`capnweb` 导入上游 API，并按对应能力声明精确 peer 与同版开发依赖。

插件私有 SDK、独立 HTTP/RPC 端点及其客户端由插件作者管理版本。通过 JSON 等数据协议交换信息时，双方约定传输格式；宿主的模块接线只覆盖它接收的运行时对象。插件间公开 Better Result 实例可使用 [Core 共享入口](./better-result.md)，原生 SDK 结果、操作回执和生命周期失败保留各自语义。

## 本地插件 API 按领域设计

同一宿主中的插件调用应直接使用领域方法。方法返回普通数据或具有明确关闭语义的对象：

- 返回快照对象时，建议返回浅冻结或不可变数据，避免调用方修改影响内部状态；
- 返回连接句柄时，应明确说明资源由谁负责关闭，并在插件停止时提供失效保护。

## 页面 API 只公开客户端需要的能力

面向 Workbench 前端暴露的接口，通常将 DTO 定义、接口描述与路由放置在 `workbench.ts` 中。这样前端与服务端能够共享同一份 TypeScript 类型契约：

```ts
import { createWorkbenchRenderer } from '@pluxel/workbench/react'
import { OrdersWorkbench } from '../workbench.ts'

export const overviewScope = createWorkbenchRenderer(OrdersWorkbench.overview)

export const ordersQuery = overviewScope.query(({ api }) => ({
	queryKey: ['orders', 'snapshot'] as const,
	queryFn: () => api.snapshotDto(),
}))
```

## RPC 方法名表达返回值所有权

为了让前端开发者仅凭方法名就能辨别返回的是纯数据还是可调用对象，Workbench 的 RPC 接口遵循以下命名规范：

| 方法命名规范                | 返回值类型                                | 示例                                                   |
| --------------------------- | ----------------------------------------- | ------------------------------------------------------ |
| **以 `*Dto` 结尾**          | 纯数据（快照、列表、分页、写入回执）      | `snapshotDto()`、`listDto(query)`、`updateDto(params)` |
| **标准动词（无 DTO 后缀）** | 无返回值命令操作                          | `refresh()`、`remove(id)`                              |
| **标准动词（无 DTO 后缀）** | 返回可调用的 Capability、订阅句柄或长任务 | `watch(observer)`、`openSession(config)`               |

例如，`refreshDto(): Promise<OrdersSnapshot>` 表示刷新数据并返回最新的订单快照；而 `refresh(): Promise<void>` 则表示触发后台刷新并等待操作完成。

## 共享 RPC 能力按作用域持有

在前端页面中，每次打开 View 或 Attachment 时，底层都会建立一个对应的生命周期作用域。在组件内直接消费此作用域提供的能力即可：

```ts
const { api } = overviewScope.useWorkbench()
```

页面内的多个组件共享同一个 `api` 引用，页面关闭时底层会自动向服务端注销对应的 RPC 会话，开发者无需手动调用释放逻辑。

## 生产者负责 DTO 边界

服务端在向前端返回数据前，应当完成输入校验、鉴权和数据字段投影。避免直接将数据库原始 ORM 实体或带有敏感私有字段的对象直接传给客户端。

可以使用 `@pluxel/workbench` 提供的 `assertWorkbenchPortableValue` 校验数据是否符合传输要求：

```ts
import { assertWorkbenchPortableValue } from '@pluxel/workbench'
import type { OrdersSnapshot } from './workbench.ts'

function projectOrdersDto(snapshot: OrdersSnapshot): OrdersSnapshot {
	const dto: OrdersSnapshot = {
		revision: snapshot.revision,
		openOrders: snapshot.openOrders,
	}
	assertWorkbenchPortableValue(dto, 'Orders snapshot')
	return dto
}
```

## 数据与资源分别持有

在处理返回结果时，区分纯数据与资源引用的生命周期：

- **纯数据（DTO）**：可以直接在 React Query 或状态库中缓存，渲染完毕后由垃圾回收机制自然处理；
- **长连接与订阅句柄**：必须由显式的所属组件持有，并在组件卸载（如 `useEffect` 清理函数）时主动注销；
- **混合结果**：如果一次调用既返回业务数据又返回可调用的句柄，应在接收时解构并分别管理，不可将包含方法的句柄整体存入通用缓存中。
