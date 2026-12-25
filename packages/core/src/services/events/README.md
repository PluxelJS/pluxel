# Events

插件之间有明确依赖时优先在提供方上公开具名 `EventChannel` 属性。`ctx.events.channel<T>()` 使用该 Context 构造独立通道。工厂在第一次读取时绑定，可直接传入其他函数。`ctx.events.group(define)` 用同一个工厂同步执行声明，快照返回对象的自有通道字段。两种创建方式都独立于 root 广播后端，effects 登记发生在订阅或等待时。提供方调用 `this.changed.emit(value)` 直接派发。消费方通过注入的 `provider.changed.on(listener)` 订阅，框架把订阅登记到消费方的 effects。

原始通道和所有消费方视图共用同一份监听器列表。首次借出通道时才创建视图缓存。每个消费方独立绑定注册方法。同一源通道的所有视图共用绑定到源实例的派发、查询和 `maxListeners` 访问器。提供方的 `emit` 直接使用 Eventure 实现。

`ctx.events.group(define)` 固定一组具名通道。提供方持有原通道的数据属性，发布时直接调用 Eventure。依赖视图通过与单个通道相同的 caller 绑定协议取得分组，每个 caller 复用一个只读分组，各字段首次读取时才取得并缓存该 caller 的通道视图。直接字段、分组字段与其他插件转交的同一分组均按最终读取它的依赖边绑定。attachment 使用当次连接的 Context。

依赖视图在读取 Plugin 属性时绑定该属性值。普通 getter 通过 `this` 读取直接通道属性时拿到同一 caller 的视图，构造时存入普通对象的通道保留原 owner。`at()`、`when()` 返回的 scope 继承创建它的视图的 owner。即使位置回调同步触发另一个视图上的注册，每次订阅仍由发起注册的视图回收。

监听实际移除时同步撤销 effects 登记，包括手工退订、按 listener 移除、信号触发、channel 清空和有限次监听完成。`waitFor` 的结果结算时撤销登记，owner 停止仍会取消未结算的等待。

`ctx.events.bus.on(name, ...)` 与 `ctx.events.bus.emit(name, ...)` 使用同一 root 内的宿主广播，事件表通过 `@pluxel/core` 的 module augmentation 扩展。每个 Context 的只读视图在首次操作广播时取得该 root 的 Eventure 后端，订阅绑定到发起注册的 owner effects。需要提供方启动顺序或替换传播时，通过真实插件依赖取得具名通道。事件名由业务数据动态决定时，由所属插件维护局部 registry。

Core commit、lifecycle diagnostics 和 route resolver invalidation 使用各自明确的 internal subscription；这些协议不进入
作者 event channel，也不通过开放字符串事件共享。

在 Core 包目录运行 `vp run bench:events`，可测量提供方通道在 0 到 64 个监听器下的同步派发、通过 16 个消费方视图轮流派发，以及宿主广播和新建 scope 的成本。适配器用例分两阶段向 bot 与提供方发布原始更新和具名消息，分别测量空通道、单个同步监听器、单个立即完成的 async 监听器下的结算。`vp run bench:caller-view` 使用真实构造函数注入，对照提供方、注入依赖和预先取得的分组或通道上的派发。
