# Eventure 0.6.0

## 从 0.5 升级

| 0.5 用法                                                               | 0.6 用法                                                                                                 |
| ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `events.queryListeners(key)` 或 `events.listenersUnsafe(key)`          | `events.listeners(key)` 返回独立数组。通过 `on`、`at` 和退订句柄修改实际注册。                           |
| `channel.fireFrom(list, x)`、`fireAsyncFrom`、`waterfallFrom` 实例方法 | 从包根导入同名函数，直接传快照。新加入的 `chainFrom` 也采用同一形式。                                    |
| `events.waterfall(key, x)`                                             | `events.waterfall(key, x, terminal)`。返回值管线提供终结函数，例如 `x => x`；副作用管线可用 `() => {}`。 |
| `preallocateEvents`                                                    | 删除该选项。第一次注册时分配监听器数组。                                                                 |
| `captureRejections: false`                                             | `captureRejections: 'none'`，包括旧版同时开启 `captureReturnedPromises` 的情况。                         |
| 默认捕获，或只设置 `captureRejections: true`                           | 省略该选项，或显式设置 `'native-async'`。                                                                |
| 开启捕获并设置 `captureReturnedPromises: true`                         | `captureRejections: 'all'`。                                                                             |
| 导入 `defaultLogger`                                                   | 省略 `logger` 使用 console，或传入提供 `warn`、`error` 的对象。                                          |

### TypeScript

两种容器共用无泛型的 `EventureOptions`，替代 `EventureOptions<E>`、`EvtChannelOptions<D>` 和 `ListenerWrapPolicy`。退订句柄使用 `Unsubscribe`，普通清理函数可直接写成 `() => void`。

两套以 `Eventure`、`EvtChannel` 开头的派发和等待结果类型统一使用事件描述符 `D`。命名事件取 `D = Events[K]`。

| 原类型的用途                         | 0.6 类型                                   |
| ------------------------------------ | ------------------------------------------ |
| `FireSyncResult` / `FireAsyncResult` | `FireSyncRecord<D>` / `FireAsyncRecord<D>` |
| `WFResult`                           | `WaterfallResult<D>`                       |
| `WaitForOptions` / `WaitForPromise`  | `WaitForOptions<D>` / `WaitForPromise<D>`  |

原 `WFKeys`、`EventureSplit` 和 `EvtChannelSplit` 用于内部参数推导。函数型事件的参数可直接取 `Parameters<D>`，其中 waterfall 描述符的最后一项为终结函数。

本工作区的子类通过 `count()` 查询注册数，通过 `listeners()` 获取可独立排序的副本。命名事件传入事件名。使用过 `_readListeners` 或 `_listeners` 的子类应迁移到这两个公开入口。

### 行为变化

- 命名事件按键的原值注册、枚举和派发。数字 `1` 和字符串 `'1'` 各自拥有独立监听器。
- `chain` 按注册顺序查找认领者，显式返回或 resolve `PASS` 表示让渡，普通 `undefined` 会认领。调用方需要自定义停止条件时继续用 `fire`；中间件需要改写参数或处理下游结果时用 `waterfall`。
- 带结果的派发和 Promise 捕获均可采纳自定义 thenable。读取一次 `then` 后会沿用该方法，保留调用时的 `this`；对象上的自定义 `catch` 不参与捕获。
- `when` 未命中时流水线使用当前参数继续。`emitAll`、`emitSettled`、`fire`、`fireAsync` 跳过未执行项；真实的 `undefined` 保留。需要关联原监听器时使用结果记录的 `fn`。普通 `emit` 仍返回开始派发时的注册数。
- `once` 和 `many` 在进入回调前使用一次额度。同步重入和旧快照共享剩余次数。谓词未命中保留额度；回调已经执行后返回 `PASS` 或抛错均消耗一次。
- `waterfall` 的 `next()` 仅在当前监听器同步执行期间有效，最多调用一次。重复或延迟调用会抛错，终结函数不会因此重复执行。
- `emit` 以普通函数形式调用监听器。依赖监听器 `this` 访问内部数组的代码应迁移到 `listeners()` 和注册、退订方法。
- `waitFor` 在派发遍历到它时观察参数。匹配结果进入 waiter 自身的 Promise，遍历继续，它不占广播结果位置。等待中的订阅被 `clear` 或 `off` 移除时，Promise 以取消错误拒绝并释放计时器。

完整签名和示例见 [API 参考](./API.md)。
