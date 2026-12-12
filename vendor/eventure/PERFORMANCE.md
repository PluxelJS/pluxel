# 性能说明

Eventure 的性能优化集中在 `emit()`。如果一个场景里触发远多于注册和移除，copy-on-write 的监听器数组通常更划算；如果频繁 `on/off`，这套取舍未必合适。

## 基本取舍

监听器数组使用 copy-on-write：

- 注册和移除监听器时创建新数组；
- `emit()` 读取当前数组引用，不执行 `slice()`；
- 监听器在触发过程中新增或移除，不影响当前这次触发。

也就是说，写入路径多付一点成本，触发路径少做分配。

## 快照语义

触发过程中修改监听器时，当前遍历集合不会变化。可以把语义理解成这样：

```ts
const snapshot = groups.get(event)?.listeners
if (snapshot) {
	for (let i = 0; i < snapshot.length; i++) {
		const listener = snapshot[i]
		listener(...args)
	}
}
```

嵌套调用的 `emit()` 重新读取当前数组。内层能看到刚注册的监听器，外层继续遍历自己的快照。

相关实现：

- copy-on-write 工具：[src/core/listener.ts](./src/core/listener.ts)
- 命名事件触发：[src/eventified.ts](./src/eventified.ts)
- 单事件通道触发：[src/channel.ts](./src/channel.ts)

## 热路径策略

- 普通 `emit()` 只读监听器函数数组。单事件通道在快照只有一个监听器时直接调用它。单参数派发使用 `listener(arg)`，其余参数使用 `listener(...args)`。
- 遍历多个监听器时在循环外捕获同步错误。调用监听器前先推进下标，`log` 或 `silent` 处理后从同一快照的下一项继续。`throw` 或 logger 自身抛错会立即结束本次触发。
- 条件、限次和异步拒绝捕获的包装器在注册时选定，普通 `emit()` 无需逐个检查订阅选项。

## Benchmark 口径

Benchmark 源码见 [emit 对照](./tinybench/onlyEmit.ts)和 [API 回归](./tinybench/apiRegression.ts)。

- `bench:compare` 的每个 sample 执行 100,000 次 emit，同步场景注册两个 listener；
- async 场景使用微任务 barrier，不收集 `100_000` 个 Promise 再 `Promise.all`；
- 跨库对照使用 `captureRejections: 'none'`。API 回归另测默认捕获和捕获普通函数返回的 Promise。
- 每轮执行后校验 listener 累计调用结果，避免 benchmark 只测到空转；
- console 表格展示 tinybench 原始 latency，PR markdown 展示每秒 emit 数、误差、样本数和由吞吐反推的单次 emit 延迟；
- PR CI 通过命令参数在同一个 tinybench 进程里同时加载 base commit 与 PR 的 `dist/index.mjs`，并把 EventEmitter3、EventEmitter2、mitt 作为同机参考线；参考库版本会写入 markdown 方便复现，但不参与回归判断；
- emit reference 使用 `base -> PR -> controls -> PR -> base` 的镜像任务位置；API regression 按 case 先执行 base/PR 镜像 warmup，再执行 `base -> PR -> PR -> base` 的稳态镜像任务并聚合，降低固定执行顺序和预热阶段带来的偏差；
- paired benchmark 只比较同一轮里的 Eventure base 与 Eventure PR，外部库不参与版本或回归对比；API regression 会在 API geomean 低于阈值或任一单 case 出现显著回归时失败；markdown 会写入 GitHub step summary/output，不再落盘两份 JSON 后二次 compare；
- `bench:compare` 提供 emit 参考线，对比 Eventure 与 EventEmitter3、EventEmitter2、mitt；
- `bench:api` 的同步派发用例只在采样前注册监听器，覆盖空事件、单监听器通道、多个监听器、不同参数个数、轮换五种参数形态，以及条件监听的一次命中与一次跳过。`on/off` 单独计时。其他用例覆盖异步拒绝捕获、emitAll、emitSettled、fire、waterfall 和 waitFor。两端都支持 0.6 责任链时，还会测量同步让渡后认领，以及异步让渡后认领。

发布验收时，从上一个正式 Git tag 单独检出源码，按该 tag 的锁文件和构建命令生成基线。性能记录要注明双方 Git 修订和运行时；同一版本号的 vendor 副本可能已有额外改动。

在 Eventure 包目录下运行下面的任务。Vite+ 会先构建当前包，再在同一个 Node 进程内运行每组对照。报告会记录实际运行时、参考库版本和采样误差。

```sh
vp run bench:compare
vp run bench:api
vp run bench:api ./baseline/dist/index.mjs ./dist/index.mjs
vp run bench:compare ./baseline/dist/index.mjs ./dist/index.mjs
```

可通过 `BENCH_TIME_MS` 调整每个 task 的测试时间。时间越长，噪声越低；CI 耗时也会增加。很短的时间适合 smoke，不适合判断回归。

## 什么时候合适

更合适：

- 高频触发；
- listener 数量小到中等；
- 注册和移除不在热路径；
- 需要稳定快照语义。

不太合适：

- `on/off` 与 `emit` 同样高频；
- 依赖“遍历过程中修改当前遍历集合”的语义；
- 需要完全模拟 Node 或浏览器内置事件系统的兼容行为。
