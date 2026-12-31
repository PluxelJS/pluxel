---
title: Management 管理服务
description: 装配宿主管理接口、权限认证与状态快照服务。
---

`@pluxel/services/management` 提供了宿主底层的管理与自省能力。它是 Workbench 界面与远程控制台的数据源，负责向客户端提供插件状态快照、配置修改与控制指令。

客户端先核对 `describe()` 返回的协议名 `pluxel.management` 和主版本。主版本需与 `@pluxel/services/management/client` 导出的 `RUNTIME_MANAGEMENT_PROTOCOL_MAJOR` 一致，版本不匹配时结束管理操作。策略按目标报告采用的 mode、来源及遮盖状态。批量自动启动回执携带 `managedRevision`，撤销在该版本下恢复原保存值，原先缺少记录时删除相应键。升级服务端时同步升级 Workbench 与管理客户端。

## 组装管理服务

在需要自定义管理通道的独立宿主中，可以组合以下核心模块：

```ts
import { elysia } from '@pluxel/services/elysia'
import { managementAccess } from '@pluxel/services/management/access'
import { management } from '@pluxel/services/management'
import { managementHttp } from '@pluxel/services/management/http'

const services = [
	elysia(), // 底层 Web 服务
	managementAccess(), // 访问控制与认证鉴权
	management(), // 核心状态投影服务
	managementHttp(), // 将管理接口挂载至 HTTP 路径
]
```

官方的 `servicesPreset()` 默认已经包含了这套管理服务。当在预设中设置 `workbench: false` 时，Workbench 前端界面将被禁用，但底层轻量的 Management API 仍可用于自动化脚本和远程管理。若需要在非 Elysia HTTP/WebSocket 服务器上承载同一套管理会话，可从 `@pluxel/services/management/endpoint` 导入 `createManagementEndpoint`（返回的端点实现 TC39 `Disposable`）。

## 开启上传脚本

`managementHttp({ scripts: true })` 显式允许已认证的管理员向 Node Host 上传并执行脚本。使用官方预设时传 `servicesPreset(startup, { managementHttp: { scripts: true } })`。默认关闭时，Runtime Session 只返回管理能力，不加载 Node 脚本 owner、求值器或执行队列。Workbench 与脚本使用同一套 Host 配置及生命周期实现。

脚本在应用进程和真实 Host 上运行，具备该进程的权限。启用这项能力意味着信任获得管理认证的脚本作者。Vite 中的项目脚本由 `hostVite({ scripts: true })` 开启，加载项目模块，与 Node 上传制品共用 SDK 和执行内核。

客户端先经原生 Runtime Session 认证取得可选的 `execution` capability，再通过 Cap’n Web 提交、查询或取消；SDK 调用留在应用进程。同一认证主体重新连接后可用原回执查询运行，关闭连接不会取消已经接纳的任务。撤回认证提供者、替换凭据或显式退出会取消相关主体的任务；取消仍要等待已经开始的实际工作结算，失败和取消都不会自动回滚或重新提交。提供者的 `authorizationSignal` 表达凭据撤回寿命，独立于连接与 provider session 的释放。

CLI 凭据从 `--credentials-file` 的 JSON 文件读取：密码模式用 `{ "password": "..." }`，TOTP 用额外的 `"code"`，已完成浏览器登录的会话可提供 `"cookie"`。CLI 在首次上传前输出并可保存只包含目标、运行标识和内容指纹的回执；查询和取消使用原回执。[完整 SDK、CLI 与资源释放示例](../development/scripts.md)。

## 编辑插件配置

单个字段和整批修改都用 `client.config.patch(owner, { remove, set }, { expectedManagedRevision })`。先按属性路径移除保存值，再合并 `set`，最后统一校验。替换整个对象时，同时移除该路径并写入新对象。路径按数组分段，`['a.b']` 只指向名为 `a.b` 的一个属性。提交前可用 `client.config.validate` 预检同一份修改。保存冲突时重新读取配置并保留本地草稿，供用户核对。

## 读取管理状态快照

通过管理客户端可以查询当前宿主所有插件的实时拓扑与运行状态：

- 插件状态快照返回只读的不可变对象，可直接在 React 或外部监控系统中消费；
- 状态中包含了每个插件节点的地址（NodeAddress）、期望状态（DesiredState）以及当前生命周期状态（LifecycleState）；
- 节点的 `issues` 提供稳定的故障码和消息；操作报告保留具体生命周期错误及可用的堆栈信息。

列表保留已经接纳但尚未启动的节点，以及仍被策略引用的不可用节点。单节点查询使用完整 node address，与列表中的对应节点采用同一状态投影。

受管出站 HTTP 的 `management.outboundHttp.get(owner)` 返回保存设置、生效值、部署限制和活动摘要。传 `null` 查询宿主默认值。编辑时通过 `save(owner, expectedRevision, settings)` 提交并返回最新受管快照，设置传 `null` 恢复继承。 [Workbench 操作](../workbench/operations.md#查看受管出站-http)

逐次请求使用 `management.logs` 的 `pluxel:outbound-http` 流。通过 `meta` 取得游标，使用 `range` 读取最近记录或 `follow` 实时接收。`filter.plugin` 接收包含 fork 的完整 `PluginNodeAddress`。

## 核对操作结果

生命周期命令的 `ok: true, status: 'applied'` 表示 Host 已完成本次操作，协调和生命周期报告均没有问题。遇到启动失败、依赖阻塞或停止排空错误时，管理接口返回 `ok: false, code: 'lifecycle_failed', status: 'applied-with-issues'`，同时保留完整 `report` 和操作后的 `control`。已经提交的修改继续有效，调用方应依据报告和当前状态决定下一步。

批量命令依次执行。每个生命周期命令的校验、执行与回执状态投影共用同一次 Host 独占操作，回执中的 `control` 表示该命令结算时的状态；随后操作仍可改变现场。生命周期批次逐项接纳，取消不会撤销已经接纳的项，并可阻止后续项。

每批接受 1–1000 项。批次输入不合法时，顶层返回 `code: 'invalid_input', status: 'rejected', state: 'unchanged'`、具体 `error` 和空 `results`。调用方应保留完整批次回执，先处理顶层拒绝，再读取逐项结果。

全部完成但存在生命周期问题时返回 `applied-with-issues`；部分操作完成、部分未应用时返回 `partially-applied`。目标拒绝保留 `state: 'unchanged'`，持久化确认失败保留 `state: 'unknown'`。只要一项结果未知，批量顶层即返回 `ok: false, status: 'unknown'`，同时保留全部逐项结果；全部已知且均未应用时才返回 `rejected`。收到未知结果后先读取业务状态，避免重投已经发生的写入。

脚本 SDK 使用相同的 Host 完成判定，成功直接返回报告，失败通过 `ScriptError.details` 保留原领域信息。配置保存的 `persistence`、`application` 和 desired/applied revision 继续分别描述保存与运行采用，完整处理示例见[自动化脚本](../development/scripts.md)。
