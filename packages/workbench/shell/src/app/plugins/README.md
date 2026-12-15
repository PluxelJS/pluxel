# 插件管理实现入口

本目录拥有插件管理：目录、分组、生命周期控制、详情与配置。插件发布的业务应用通过 Workbench publication 进入工作区，不在这里建立第二个业务应用框架。交互取舍见 [Workbench 设计规则](../../../../../../engineering/WORKBENCH_DESIGN.md)。

| 改动                 | 所有者                                                           | 输入与责任                                                                         |
| -------------------- | ---------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| 插件目录与搜索       | `catalog/PluginCatalog.tsx`、`filterModel.ts`、`searchTokens.ts` | 从管理 overview 派生；唯一搜索语法和过滤规则；当前项按 canonical route 匹配        |
| 分组、行、多选与拖放 | `catalog/organizer/`、`catalog/components/`                      | 同一目录呈现；选择、导航、拖动分别表达；持久化和 RPC 协调留在目录层，不散入 DnD 行 |
| 管理 overview        | `pluginOverview.tsx`                                             | 共享 immutable Management snapshot，不建立第二个 writable store                    |
| 自启动与运行操作     | `pluginStatusActions.ts`                                         | RPC 操作与管理 read model 刷新，区分 desired 策略与实际进程状态                    |
| 插件详情             | `detail/`                                                        | canonical owner 的 screen、context 和专属控件；配置页文档名称使用实际插件名        |
| 配置编辑与保存       | `config/`                                                        | 独立 baseline、提交快照、服务端验证与本地目录；见[配置所有权](config/README.md)    |

左侧 `PluginCatalog` 拥有分组、拖放、多选和持久搜索偏好。中央 `/plugins` 表格按 URL 预设筛选，支持批量运行命令和自动启动策略。两处消费同一份管理快照，使用 `pluginOverviewModel.ts` 的当前状态判定。需关注包含失败、不可用和等待启动，历史更新警告作为单独提示，不改变当前状态或操作。

分组保存和恢复自动分组共用 `catalog/useCatalogLayout.ts` 的串行写入。待提交的完整布局属于管理会话，隐藏左侧面板不会取消。目录显示最新草稿，写入完成后采用服务端确认的分组。明确拒绝时保留上次确认结果，结果未知时重新读取，读取失败单独提示并允许重读。未分组区内部的排序只影响本地显示，显式保存才会把未变更的自动分组固定下来。

编辑分组和移动插件时，弹窗持有打开时的分组引用。刷新只改变插件状态时保留输入和移动目标。读取失败时可在弹窗内重试。若组标识、名称、组序、成员或成员顺序已变化，需重新打开弹窗核对，避免完整布局覆盖刚读到的变更。

`pluginStatusActions.ts` 原样保留 Management 的完整批次回执，按其 `status` 刷新 read model。顶层输入拒绝直接显示服务端错误；逐项执行回执仍须与请求数量对应，错数会刷新状态并报告协议错误。单项、批量与恢复操作共用 `pluginControlBatchPresentation.ts` 呈现拒绝、部分应用、协调问题和未知结果，诊断保留整份回执；未知结果不自动重试。

右侧 `../workbench/PluginTools.tsx` 展示当前插件信息、依赖、扩展目录和日志策略。扩展列表和顶部查找均通过 `session.openPanel(entry)` 打开独立原生标签。底栏 `ConsoleLogsTool` 跟随活动插件，隐藏时释放订阅。点击插件名新开按实例筛选的日志文档，原配置页保留草稿。

目录提示不能成为滚动遮挡层。`CatalogHints` 统一抑制滚动中的 tooltip，`CatalogTooltip` 只提供必要短提示；完整详情通过明确操作进入。筛选、折叠和虚拟化变更需同时检查多选与批量操作的目标范围。

只在本领域使用的 helper 留在本目录。配置 schema 分组、anchors、状态徽标和提交逻辑复用 `config/`，不在详情或侧栏另写缓存和规则。按[验收指南](../../../../../../engineering/WORKBENCH_FLEXLAYOUT_VALIDATION.md)选择目录、配置和上下文面板回归。
