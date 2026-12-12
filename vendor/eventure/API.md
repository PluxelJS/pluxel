# API

这份文档记录 Eventure 的公开接口。README 只保留快速上手和能力索引，具体签名和行为以这里为准。

## 事件类型

事件描述可以写成 tuple，也可以写成函数签名：

```ts
interface Events {
	message: [text: string]
	sum: (a: number, b: number) => number
}
```

tuple 适合无返回值事件；函数签名适合需要收集 listener 返回值的事件。

## Eventure

`Eventure<E>` 管理一组命名事件，注册和派发通过事件名选择通道。字符串、数字和 symbol 按原值区分，例如 `1` 和 `'1'` 可分别注册和清理。

```ts
import { Eventure } from 'eventure'

const events = new Eventure<Events>()
```

### 构造参数

```ts
new Eventure<Events>({
	captureRejections: 'native-async',
	errorPolicy: 'log',
})
```

两个构造器都接受 `EventureOptions`。

| `captureRejections`      | 注册时包装的 listener                       |
| ------------------------ | ------------------------------------------- |
| `'native-async'`（默认） | 原生 `async function`                       |
| `'all'`                  | 所有 listener，包括返回 thenable 的普通函数 |
| `'none'`                 | 直接注册原函数                              |

`errorPolicy` 可以设为 `'log'`（默认）、`'silent'` 或 `'throw'`，控制同步广播抛错和被捕获的异常如何处理。需要等待业务成功或失败时，使用带结果的派发方法。`logger` 默认使用 console，自定义对象只需提供 `warn(message: string)` 和 `error(reason: unknown)`。

### 注册和移除

```ts
const off = events.on('message', listener, { signal })
events.at('message', 'front').on(listener)
events.at('message', 2).once(listener)

events.off('message', listener)
events.clear('message')
events.clear()
```

- `on(event, listener, options?)`：尾部注册 listener，返回退订函数。
- `at(event, position)` 返回带位置的注册 scope。`position` 支持 `'front'`、`'back'`、有限数值和返回有限数值的 `(ctx) => number`。数值会截断为整数，再限制在当前监听列表范围内。
- `off(event, listener)`：移除一个 listener，返回是否真的移除。
- `clear(event?)`：清空指定事件；不传事件名时清空全部。
- 注册尾参 `options` 是只有可选 `signal` 字段的普通对象。传入其他字段、位置或条件函数会在注册时抛出 `TypeError`。
- 在支持 `Symbol.dispose` 的环境，退订函数同时是 `Disposable`，可以直接返回给资源所有者或配合 `using` 使用。

### 限次和条件监听

```ts
events.once('message', listener)
events.many('message', 3, listener)

events.when('message', (text) => text.startsWith('ok:')).once(listener)
events.at('message', 'front').when(Boolean).many(3, listener)
events.waitFor('message', { timeout: 1000, filter: Boolean })
```

- `once(event, listener, options?)`：命中一次后自动退订。
- `many(event, times, listener, options?)`：命中指定次数后自动退订，`times` 必须是正整数。
- `when(event, predicate)` 需要传入条件函数。返回的注册 scope 支持 `on`、`once`、`many`，也可以继续 `.at(...)` 组合。
- `waitFor(event, options?)`：返回带 `cancel()` 方法的 Promise，resolve 值是事件参数 tuple。
- `waitFor` 支持 `timeout`、`signal` 和 `filter`。`timeout` 必须是非负有限数。传入的信号已中止或在等待中中止时，Promise 以原始的 `signal.reason` 拒绝。`filter` 抛错也会拒绝等待并清理监听器。

有限次注册按进入 listener 的次数计。谓词未命中保留次数；命中后在进入回调前占用一次，最后一次同时退订。同步重入、并发派发和较早取得的快照共享这个额度。返回 `PASS`、抛错或异步失败都已使用一次调用。

`waitFor` 只观察遍历到它的事件，匹配结果交给自身的 Promise。它让责任链和 waterfall 继续，也不占广播结果的位置。排在认领者之后的 waiter 会等到下次派发再尝试匹配。通过 `clear` 或 `off` 移除等待中的监听器时，效果和调用 `cancel()` 相同，Promise 以取消错误拒绝。

### 触发

```ts
events.emit('message', 'hello')

const values = await events.emitAll('sum', 1, 2)
const settled = await events.emitSettled('sum', 1, 2)
```

- `emit(event, ...args)`：同步遍历当前快照，返回快照中的注册数，包含条件未命中项。
- `emitAll(event, ...args)`：等待所有 listener 结果；listener throw 或 reject 时 reject。正常返回的 `Error` 对象会作为普通返回值保留。
- `emitSettled(event, ...args)`：始终 resolve，返回 `{ fn, status, value | reason }[]`。

`emit()` 以普通函数形式调用监听器。触发开始时确定要遍历的注册：此后新增的监听器留到下次派发，普通监听器在本次派发中退订仍可能被调用。限次监听器会检查共享的剩余额度；已经结算或取消的 waiter 会跳过。

`emitAll` 和 `emitSettled` 按快照顺序收集实际执行的结果。条件未命中或额度用尽的项会跳过，真实返回的 `undefined`、`PASS` 和 `Error` 都保留。按位置消费结果的代码应注意返回数组可能短于注册数；需要关联 listener 时使用 `emitSettled` 的 `fn`。谓词抛错会使 `emitAll` 拒绝，并在 `emitSettled` 中形成该订阅的 rejected 记录。

### 监听器上限

```ts
events.maxListeners = 20
events.maxListeners = 0 // 不限制
```

`maxListeners` 默认是 `10`。注册后超过上限时会通过 `logger.warn` 提示；设置为 `0` 或 `Infinity` 表示不限制。其他值必须是非负整数，否则会抛出 `RangeError`。

### 逐个消费

```ts
for (const record of events.fire('sum', 1, 2)) {
	if (record.type === 'error') break
}

for await (const record of events.fireAsync('sum', 1, 2)) {
	if (record.type === 'success') console.log(record.result)
}
```

- `fire(event, ...args)`：返回同步 generator，每次 yield 一个 listener 的执行结果。
- `fireAsync(event, ...args)`：返回 async generator，逐个等待 listener。
- 对已选 listener 逐项消费时，从包根导入 `fireFrom` 或 `fireAsyncFrom`。

`fire()` 的记录类型包括：

- `{ type: 'success', fn, result }`
- `{ type: 'error', fn, error }`
- `{ type: 'async', fn, promise }`

`fireAsync()` 的记录类型包括：

- `{ type: 'success', fn, result }`
- `{ type: 'error', fn, error }`

条件未命中或额度用尽时，迭代器继续寻找下一个可执行的 listener。记录里的 `fn` 始终是用户注册时传入的原始 listener。
正常返回或 resolve 的 `Error` 对象是 `success` 结果；只有 throw/reject 会进入 `error` 结果。

### Chain

`chain(event, ...args)` 按注册顺序寻找第一个认领者。谓词未命中会跳过；实际执行的 listener 可以返回或 resolve `PASS` 让下一位继续。其他值都认领，包括 `undefined`、`false` 和作为值返回的 `Error`。

```ts
import { Eventure, PASS } from 'eventure'

type Resolve = (id: string) => string | typeof PASS
const events = new Eventure<{ resolve: Resolve }>()
const off = events.when('resolve', (id) => id.length > 0).on((id) => (id === 'home' ? '/' : PASS))
try {
	const result = await events.chain('resolve', 'home')
	if (result.handled) console.log(result.value)
} finally {
	off()
}
```

- 命中返回 `{ handled: true, value, fn }`，`fn` 为注册时传入的函数。全部让渡或通道为空时返回 `{ handled: false }`。
- 走到的 listener 全部同步返回时，调用直接得到结果。遇到 thenable 后，派发串行等待其结果并返回 Promise。同步阶段的异常直接抛出，异步阶段的异常使 Promise reject，两者都终止链。
- `chain` 在开始时读取一份监听器快照，跨越 `await` 后仍使用它。新注册和退订影响下一次派发，已用尽的次数对所有快照生效。`chainFrom(listeners, ...args)` 使用调用方给定的只读快照，派发结束前须保持该数组的内容不变。

### Waterfall

```ts
interface Pipeline {
	num: (value: number, next: (value: number) => number) => number
}

const pipeline = new Eventure<Pipeline>()
const result = pipeline.waterfall('num', 1, (value) => value)
```

`waterfall(event, ...args)` 让 listener 通过最后一个参数 `next` 串联执行。返回值形如 `{ ok, value }`：

- `ok: true`：所有实际执行的 listener 都同步调用了 `next`。
- `ok: false`：某个 listener 没有调用 `next`，流水线被中断。

条件未命中会沿用当前参数继续执行。已执行的 listener 可以通过省略 `next` 截断，也可以在 `next` 返回后处理结果。每层的 `next` 只可在该 listener 的同步调用期间使用一次。重复调用、listener 返回或抛错后再次调用（包括跨越 `await`）会抛出异常，后续 listener 和终结函数不会因此重新执行。

最后一个参数是必填的终结函数。链走到底时使用它的返回值，函数也可以出现在前面的业务参数中。只执行副作用的管线可传 `() => {}`。对显式快照执行流水线时，从包根导入 `waterfallFrom`。

### 查询与显式快照

`count(event)` 返回注册数，`events()` 列出当前有监听器的事件名。`listeners(event)` 返回独立的数组副本；调用方可以在副本上筛选、排序。快照中的注册共享原订阅的条件与剩余次数。

```ts
import { chainFrom } from 'eventure'

const selected = events.listeners('sum').slice(0, 2)
const claim = await chainFrom(selected, 1, 2)
```

`chainFrom`、`fireFrom`、`fireAsyncFrom`、`waterfallFrom` 都是包根的函数，只读取传入的 listener 数组。迭代或等待期间请保持这份数组稳定。派发整个通道时直接调用实例方法，内部可以复用写时复制快照。

## EvtChannel

`EvtChannel<D>` 只管理一个事件，方法语义与 `Eventure` 基本相同，只是省略事件名。

```ts
import { EvtChannel } from 'eventure'

const channel = new EvtChannel<[text: string]>()

channel.on((text) => console.log(text))
channel.emit('hello')
```

常用方法：

- `on(listener, options?)`
- `at(position).on(listener, options?)`
- `off(listener)`
- `clear()`
- `emit(...args)`
- `emitAll(...args)`
- `emitSettled(...args)`
- `count()`
- `listeners()`
- `once(listener, options?)`
- `many(times, listener, options?)`
- `when(predicate)`
- `waitFor(options?)`
- `chain(...args)`
- `fire(...args)`
- `fireAsync(...args)`
- `waterfall(...args)`

`EvtChannel` 使用与 `Eventure` 相同的构造参数。
`maxListeners` 语义也相同：默认 `10`，`0` 或 `Infinity` 表示不限制。
