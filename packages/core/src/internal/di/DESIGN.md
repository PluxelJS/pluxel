# Core 内部依赖图

[PluginDefinitions](../../plugins/runtime/PluginDefinitions.ts) 把插件节点转换成 [DraftGraph](./graph.ts) 声明。节点以 interned `PluginNodeSlot` 为 key，可以提供多个 token。每个 token 只能有一个有效提供者。声明中的 `create` 在激活时按 `deps` 的原顺序接收实例。`optionalDeps` 参与排序、环检测和重启，允许缺失，不传入构造函数。

## 从草稿到已提交图

1. 草稿只保存相对已提交图的编辑。撤回新增声明或恢复原声明会消除对应编辑，全部抵消时沿用已提交快照。`put` 按 key 写入或更新声明，`remove` 撤回节点。级联删除按草稿当前的必需边计算，已改绑的消费者使用最新输入，可选观察者保留。
2. `build()` 首次从空图开始，后续沿用已提交的图。先撤回变动的 token 再分配提供者，只重算修改过的声明和改绑 token 的直接消费者。token 冲突、必需依赖缺失和环均通过 [GraphBuildError](./errors.ts) 报告。
3. `commit()` 发布已验证的候选图，并拒绝已过时的构建结果。若构建后又编辑过草稿，后续改动留到下一次构建。`reset()` 丢弃未提交的编辑。外层事务负责并发协调和生命周期提交资格。

[快照索引](./indexes.ts) 共享未修改的 radix 表页和 token 索引。必需输入保留构造参数的位置和重复项。排序和环检测对同一提供者只访问一次。反向索引按消费者去重，每批只记录变化的成员，发布时一次更新受影响的列表。未解析的可选 token 仍保留消费者，提供者出现时可以重新关联。

`delta.added` 和 `removed` 分别记录新增和撤回的 key。同一 key 的声明改变才进入 `replaced`。`affected` 是这次重算输入的节点集合。token 换了提供者时，原节点与新节点各自按身份计算变更，操作顺序不影响分类。

## 实例与生命周期

[`Runtime`](./runtime.ts) 绑定单个快照，跨快照按节点 key 共享实例表。首次解析沿必需边用显式栈构造实例，保留参数顺序与重复输入。构造失败时清除本次解析标记，已成功的提供者仍可复用。

`PluginDefinitions` 用节点记录身份区分实现换代和依赖配置编辑，提交时清除撤回或换代的实例。[CommitPlan](../../plugins/runtime/plugin-service/CommitPlan.ts) 对比新旧图中必需构造参数的最终 slot，避免中途改绑再恢复导致无效重启。

[PluginService](../../plugins/runtime/PluginService.ts) 在旧图上追踪运行中的下游，按依赖顺序停启和释放资源。可选提供者首次就绪时，先确认启动成功，再刷新已有观察者。对外的 `CommitSummary.pluginChanges.replaced` 保留同一节点的 `from` 和 `to`。生命周期细节见 [Core 生命周期](../../../../../engineering/CORE_LIFECYCLE_SEMANTICS.md)。

## 验证

在 `packages/core` 运行 `vp test run tests/internal/di tests/plugins`，覆盖快照、改绑、冲突、深链、级联、实例失效和下游实际换代。`vp run bench:di` 将当前测量写入 `.bench-results/di/`。[迁移期基准](../../../benchmarks/di-migration-vs-diod.md) 保留当时的工作负载和环境。
