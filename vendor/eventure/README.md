<h1 align="center">Eventure</h1>

<p align="center">
<b>Eventure</b> 是一个类型友好的事件库。除了常规事件注册和触发，它重点支持 <a href="#功能与示例">调用方中断、监听方短路、条件监听、等待下一次事件</a> 等控制流能力，并把高频触发路径作为主要性能优化目标，见 <a href="#性能">性能</a>。
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/eventure"><img src="https://img.shields.io/npm/v/eventure?style=flat-square" alt="NPM version"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/npm/l/eventure?style=flat-square" alt="License"></a>
</p>

## 安装

```bash
vp add eventure
```

## 基础用法

```ts
import { Eventure } from 'eventure'

interface Events {
	message: [text: string]
	sum: (a: number, b: number) => number
}

const events = new Eventure<Events>()

const unsubscribe = events.on('message', (text) => {
	console.log(text)
})

events.emit('message', 'hello')
unsubscribe()

events.on('sum', (a, b) => a + b)
const results = await events.emitAll('sum', 1, 2)
```

无返回值事件用 tuple 写；关心 listener 返回值时，用函数签名写。详见 [API 参考](./API.md)和 [0.6.0 升级说明](./CHANGELOG.md)。

## 功能与示例

- 顺序认领：[chain](./API.md#chain) 遇到第一个认领者时返回，listener 可以返回 `PASS` 让下一位继续。
- 调用方控制中断：[fire / fireAsync](./API.md#逐个消费) 逐个产出 listener 的 `success` / `error` / `async` 结果；调用方可以 `break` / `return`，后续 listener 不会继续执行。
- 监听方控制短路：[waterfall](./API.md#waterfall) 让 listener 通过 `next` 串联；某个 listener 不调用 `next` 时流水线停止，并返回 `{ ok: false, value }`。
- 单事件通道：[EvtChannel](./API.md#evtchannel) 适合只管理一个事件的场景，方法与 `Eventure` 基本一致但不需要事件名。
- 条件、限次与位置监听：[once / many](./API.md#限次和条件监听)、[when](./API.md#限次和条件监听) 和 [at scope](./API.md#限次和条件监听) 支持一次性、限次、带 predicate 和指定插入位置的监听。
- 等待下一次事件：[waitFor](./API.md#限次和条件监听) 支持过滤、超时、取消和 `AbortSignal`。
- 批量收集结果：[emitAll / emitSettled](./API.md#触发) 分别对应快速失败和 settled 结果收集。

## 性能

监听器列表写时复制，普通 `emit()` 复用派发开始时的快照。读多写少的事件通道可以省掉每次广播时复制监听器的开销。

在源码工作区运行 `vp run bench:compare` 可比较 Eventure、EventEmitter3、EventEmitter2 和 mitt 的同步、异步广播。比较 Eventure 两个构建请使用 `vp run bench:api`。基准场景、运行参数和回归判定见[性能说明](./PERFORMANCE.md)。
