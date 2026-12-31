# 插件托管状态

Core 管理 `ctx.state` 的恢复、快照、写入与撤回。`@pluxel/core/store` 直接重导出 `@tanstack/store`，Core 将它作为普通运行依赖。插件与 Core 通过这个入口使用同一份响应式运行时。[插件用法](../docs/plugin-development/state.md) · [文档后端](FS.md#host-文档与关闭)

## 所有者与写入边界

每个 canonical node（含 fork）在同一 Core 中最多有一个 writer。Part 和依赖视图通过 owning generation 获取同一个服务。首次 `open(initial, options?)` 校验初值、登记关闭清理并接纳恢复任务；`options` 支持 `{ schema?, durable?, signal? }`（`durable: true` 要求宿主后端声明具备跨重开持久性，`signal` 用于取消等待恢复）。在恢复完成前撤回的运行代不会发布快照。全代共用这次恢复及原生 Store，且以同一 schema 引用校验。

`ManagedStore` 在原生 updater 写入 atom 前校验同步 Standard Schema 与纯 JSON，将通过校验的快照复制并深冻结，检查编码后的 UTF-8 字节数，再登记 revision。Core 通过 `WeakSet` 识别此前处理的子树。同步重入的订阅者观察到已登记的 revision。原生 `batch()` 合并通知，writer 仍按接纳顺序记录更新。错误码统一由封闭联合 `StateErrorCode` 约束，对已关闭/退役的 Store 或状态服务继续操作抛出 `StateError('closed')`。

## 快照与 publication

`services/state/nodes/<canonical node SHA-256>.json` 保存 UTF-8 文档。envelope 包含 `format: "pluxel.state"`、`formatVersion: 1`、`identity: { kind: "plugin", node }`、`state`，默认完整上限为 8 MiB。只有缺失文档时采用初值。恢复期可以接纳 schema 提供的默认值，仍保持只读。

运行代发布同步开启 autosave，IO 在 microtask 中安排。init 失败或撤回时丢弃候选。显式 `flush({ signal? })` 可以在 init 内提交已接纳的快照（`signal` 只取消等待，不中断已开始的写盘）。调用时的 revision 构成确认屏障，等待该 revision 或更新的快照落盘。队列保留至多一个提交中的快照和一个最新待提交快照。关闭先拒绝新操作并排空已经接纳的调用，再停止观察，固定并排空最后一个已发布的 revision。退役 Store 的原生内存更新仍经校验。 [生命周期语义](CORE_LIFECYCLE_SEMANTICS.md)

## 外部快照与故障恢复

后端按 key 通知变更。writer 等已接纳的本地写入结算后，读取完整文档并检查身份、格式、预算和 schema。同一个 Store 通过 `replaceExternal()` 更新，原生订阅者和派生 Store 都会收到通知。应用外部 revision 时直接记为已保存，业务订阅者重入产生的写入另行登记。读取发生暂时性 I/O 错误时会重试，后续有效内容清除诊断。无效内容和删除的文件保留运行中有效值。

内部 `requireStateHost(root)` 提供 `status()`、`recover(node, action)`（`node` 接受 `PluginNodeTarget`，经 `resolvePluginNodeAddress` 规范化）与 `flushPending()`。状态报告当前、已保存和待保存的 revision 以及提交结果 `confirmed` 或 `unknown`。失败 writer 保留最近接纳的快照，阻止新运行代接管。停止后，`retry` 重试保留的快照，`discard` 丢弃候选并检验实际后端。同一恢复操作共用在途任务，成功后释放 writer 所有权。

Worker Host 在事件 scope 释放后调用 `flushPending()`，各活跃 writer 并行排空，某个后端失败留在对应 writer 的状态中。跨实例完整快照采用后写覆盖，需要一致更新的业务由数据库拥有。[Worker 持久文档](../docs/host/runtime-portability.md#cloudflare-持久文档)

## 实现与回归入口

- `packages/core/src/state` 包含 codec、原生 Store 子类、writer、运行代服务和错误契约。
- `packages/core/tests/storage/state*.test.ts` 验证恢复、publication、重入、排空和故障回执。
- `packages/host/tests/browser/storage.test.ts` 验证真实浏览器和 Dedicated Worker 的 IndexedDB。
- `packages/host/tests/cloudflare/state.test.ts` 验证 workerd 事件级排空和 KV、D1 重开恢复。
