# Core 内部依赖图

[PluginDefinitions](../../plugins/runtime/PluginDefinitions.ts) 把插件节点转换成 [DraftGraph](./graph.ts) 声明。节点以 interned `PluginNodeSlot` 为 key，可以提供多个 token。每个 token 只能有一个有效提供者。声明中的 `create` 在激活时按 `deps` 的原顺序接收实例。`optionalDeps` 参与排序、环检测和重启，允许缺失，不传入构造函数。

## 从草稿到已提交图

1. `put` 按 key 写入或更新声明，`remove` 撤回节点。级联删除按草稿当前的必需边计算，已改绑的消费者使用最新输入，可选观察者保留。
2. `build()` 校验 token 冲突、必需依赖缺失和环，错误见 [GraphBuildError](./errors.ts)。增量构图重算修改过的声明和 token 改绑的直接消费者，按需更新正反向边。未变化的 radix 表页与 token 索引共享，旧快照仍可独立读取。
3. `commit()` 发布已验证的候选图。若构建后又编辑过草稿，后续改动留到下一次构建。`reset()` 丢弃未提交的编辑。外层事务负责检查候选版本和提交资格。

`delta.added` 和 `removed` 分别记录新增和撤回的 key。同一 key 的声明改变才进入 `replaced`。`affected` 是这次重算输入的节点集合。token 换了提供者时，原节点与新节点各自按身份计算变更，操作顺序不影响分类。

## 实例与生命周期

[`Runtime`](./runtime.ts) 绑定单个快照，跨快照按节点 key 共享实例表。首次解析沿必需边用显式栈构造实例，保留参数顺序与重复输入。构造失败时清除本次解析标记，已成功的提供者仍可复用。

`PluginDefinitions` 用节点记录身份区分实现换代和依赖配置编辑，提交时清除撤回或换代的实例。[CommitPlan](../../plugins/runtime/plugin-service/CommitPlan.ts) 对比新旧图中必需构造参数的最终 slot，避免中途改绑再恢复导致无效重启。

[PluginService](../../plugins/runtime/PluginService.ts) 在旧图上追踪运行中的下游，按依赖顺序停启和释放资源。可选提供者首次就绪时，先确认启动成功，再刷新已有观察者。对外的 `CommitSummary.pluginChanges.replaced` 保留同一节点的 `from` 和 `to`。生命周期细节见 [Core 生命周期](../../../../../engineering/CORE_LIFECYCLE_SEMANTICS.md)。

## 验证

在 `packages/core` 运行 `vp test run tests/internal/di tests/plugins`，覆盖快照、改绑、冲突、深链、级联、实例失效和下游实际换代。`vp run bench:di` 将当前测量写入 `.bench-results/di/`。[迁移期基准](../../../benchmarks/di-migration-vs-diod.md) 保留当时的工作负载和环境。
