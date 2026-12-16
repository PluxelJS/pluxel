# Commands 的静态定义与远程调用

[架构总览与 Agent 调用](AGENT_COMMANDS.md)说明公开命令如何被发现和执行。本页讨论插件作者、静态调用方与应用装配的契约。以 [Commands 当前边界](../COMMANDS.md) 和 [PR #41 的登记捕获](https://github.com/PluxelJS/pluxel/pull/41) 为基础。下文的 `PluginRef` 统一归属、纯契约子路径、静态捕获、单 `invoke` Cap’n Web 网关、TypeBox 直推类型与 `errorReasons` 清单扩展均为提案。

## 用 PluginRef 统一命令归属与契约拆分

当前 `definePluginCommands(Owner, tree)` 要求在运行期传入 Plugin 类本身，导致两类摩擦：单文件插件必须把命令树写在类定义之后绕开 TDZ；重实现插件（如 [PackageManager](../../plugins/package-manager/src/index.ts)）无法拆出纯契约子路径，只调用命令的文件或清单构建求值子进程都会把整棵插件实现依赖树拉入模块图。

**建议统一由 `@pluxel/core` 的 `definePluginRef<T>()` 提供命令归属，移除接受 Plugin 类构造函数的入口，只保留一套声明 API。** `definePluginRef<T>()` 已同时支持同模块本地类和跨文件 `import type`，由现有 Rolldown 语义 pass lower 为规范的 `PluginDefinitionAddress`，且不引入额外的插件依赖边。

```ts
// 单文件插件：src/notes.ts（命令树可放在类前或类后，无 TDZ 限制）
import { BasePlugin, definePluginRef, Plugin } from '@pluxel/core'
import { Commands, defineCommandSpec, definePluginCommands } from '@pluxel/commands/pluxel'
import { Type } from '@pluxel/commands/typebox'

const NotesRef = definePluginRef<Notes>()

export const noteCommands = definePluginCommands(NotesRef, {
	read: defineCommandSpec({
		description: '读取共享笔记',
		input: Type.Object({ id: Type.String() }),
		output: Type.Object({ text: Type.String() }),
	}),
})

@Plugin()
export class Notes extends BasePlugin {
	protected override init() {
		this.ctx.service(Commands).register(noteCommands, { read: ({ id }) => this.read(id) })
	}
}
```

```ts
// 独立纯契约子路径：src/commands.ts（导出为 ./commands，根入口直接再导出同一对象）
import type { PackageManagerPlugin } from './index.ts'
import { definePluginRef } from '@pluxel/core'
import { defineCommandSpec, definePluginCommands } from '@pluxel/commands/pluxel'

const PackageManagerRef = definePluginRef<PackageManagerPlugin>()

export const packageManagerCommands = definePluginCommands(PackageManagerRef, {
	confirm: defineCommandSpec({/* ... */}),
})
```

- **签名与校验**。`PluginRef<T>` 对 `T` 保持不变性，因此签名为 `definePluginCommands<Owner extends BasePlugin, const Tree extends CommandSpecTree>(owner: PluginRef<Owner>, tree: Tree)`。`@pluxel/core/internal` 导出 `isPluginRef`，`definePluginCommands` 在运行期拒绝伪造的 `{ definition }` 普通对象。
- **立即可用的地址**。lower 后的 `PluginRef` 已持有冻结的 `PluginDefinitionAddress`，`CommandDef.definition` 从惰性 getter 简化为直接冻结的数据字段。不经过语义 pass 的底层单元测试继续使用 `@pluxel/test/unsafe` 已导出的 `__definePluginRef`。
- **明确保留 `defineCommandSpec`**。不改成内联普通对象叶子。`defineCommandSpec` 同时承担三项不可替代的契约职责：锚定叶子内 `input` → `cli` 兄弟字段推导、在拼错或缺少字段时立即报错而不落入递归子树分支、为可复用 `Part` 与宿主 `Plugin` 提供共享的 `CommandSpec` 对象身份。

## 调用方应当能从补全找到命令

已知提供方时，调用方从插件包入口或其纯契约 `./commands` 子路径导入命令树，沿属性选择操作。只调用命令的文件不需要导入 Plugin 类，也不会加载插件实现依赖。以 [PackageManager](../../plugins/package-manager/src/index.ts) 为例，下面的函数接收 Host 提供的 Commands 服务和确认界面。

```ts
import type { Commands } from '@pluxel/commands/pluxel'
import { packageManagerCommands } from '@pluxel/plugin-package-manager/commands'

async function confirmPlan(
	commands: Commands,
	planId: string,
	approve: (planId: string) => Promise<boolean>,
) {
	const selected = commands.capture(packageManagerCommands.confirm)
	if (selected.isErr()) return selected
	if (!(await approve(planId))) return
	return await selected.value.execute({ planId })
}
```

立即调用沿用 `commands.execute(packageManagerCommands.confirm, { planId })`。两条路径共享输入、输出、上下文和错误推导。确认期间若登记被替换，界面要求用户重新选择。安装计划是否仍然适用继续由业务层复核。

## 哪些命令必须 export

**建议要求可复用插件包对外承诺的静态命令从包入口导出命令树；重实现或面向跨包消费的包同时提供纯契约子路径（如 `./commands`），根入口直接再导出同一对象。** 消费方既能从导出 Plugin 的同一入口发现它，也能通过 `./commands` 零实现依赖地导入契约。树的叶子通过属性访问，无需逐条新增具名导出。沿用已有名称，新树推荐按业务命名，如 `noteCommands`。

| 场景                                 | 提供方责任                                                     | 调用方依据                                       |
| ------------------------------------ | -------------------------------------------------------------- | ------------------------------------------------ |
| 包提供给其他插件或应用编排的固定命令 | 导出归属到 Plugin 的同一棵树，包括配置决定是否登记的固定叶子   | 导入定义，处理运行时缺席                         |
| 重实现或面向跨包契约消费的插件包     | 用 `PluginRef` 在 `./commands` 定义树，根入口 re-export 原对象 | 纯契约子路径导入，避免拉入插件实现依赖           |
| Part 在多个 Plugin 中复用            | 需要跨模块组装时导出规格树，由宿主包导出归属后的公开命令       | 使用宿主命令树，避免重复填写 Part 前缀           |
| 应用内部登记、测试夹具               | 无需扩大包的公开面                                             | 本地定义                                         |
| 运行时发现的第三方能力               | 目录提供描述，消费者无需安装提供方源码                         | 直接使用选中的 descriptor                        |
| 跨进程调用                           | 应用用 `defineCommandApi` 选择暴露范围，提供纯契约入口与清单   | 契约入口 TypeBox 直推，或远端 `catalog` 一次拉取 |

模块导出、Host 当前登记、远程暴露和执行授权是四件独立的事。未导出的登记仍可能出现在本地目录。导出整棵树也不应自动将所有叶子开放给远程调用方。

### 如何执行这条规则

1. 首先给对外承诺静态命令的包写消费者测试。从包入口与 `./commands` 子路径分别导入树，验证两者为同一对象引用、构建产物的 JS/声明文件推导正确、且 `./commands` 不触发插件实现模块加载。只从源码相对路径导入会漏掉入口丢失。
2. 用 PackageManager 验证根入口、`./commands` 子路径、开发期 HMR 入口与构建入口在各自环境内都能解析出一致的 `PluginDefinitionAddress` 并完成登记和调用。禁止按相同 schema 重建另一棵树。
3. 对明确作为公共契约的树，评估在插件包检查里追踪其导出链，支持具名再导出和子路径。诊断指向定义位置与缺失的入口。仅凭 `register` 无法判定对外承诺，未知情况交给消费者测试。运行时不扫描模块、不补导出。

待决策的是如何标识包承诺的静态命令集合。先用消费者测试列出实际承诺，等多个包出现重复维护成本再考虑统一声明。不要让提供方再抄一份字符串命令清单。

### 领域错误清单与统一跨进程业务拒绝

`assertDomainErrorClasses` 在声明 `defineCommandSpec({ errors: [...] })` 时已安全读取每个领域 `TaggedError` 的 `_tag`（如 `'note_not_found'`）。**建议将排序去重后的 `readonly errorReasons?: readonly string[]` 自动写入 `PublishedCommandDescriptor` 与 `commands.json`（空列表省略），并纳入 `contractHash`；同时在跨进程 wire 上废除 `CommandDomainError` 外壳，将声明式领域错误与通用的 `CommandRejectedError` 统一投影为唯一的 `{ _tag: 'CommandRejectedError', reason, message, details? }`。**

- 插件作者零额外语法，进程内继续保留强类型 `TaggedError` 实例（`NoteNotFound.is(err)`）和 `CommandRejectedError` 兜底，不另建第二套错误 Schema DSL。
- 插件把临时的 `CommandRejectedError({ reason: 'prepare_failed' })` 升级成声明式 `TaggedError('prepare_failed')` 时，对所有远端客户端与 Agent **100% 非破坏兼容**；远端调用方只需分支一种业务拒绝标签（`CommandRejectedError`），再按 `reason` 处理。
- 跨进程清单、MCP 投影与 Agent `catalog.get` 都能直接得知可预期的领域拒绝标签；完整的 `details` 结构类型由 TypeScript 契约入口的 TypeBox / `CommandApiErrors` 推导。
- 若 `commands.json` v4 已有外部已发布消费方，新增 `errorReasons` 与点分规范路径规则时顺带将清单 `schemaVersion` 升至 5；尚在未发布窗口内可直接随本轮重构定稿。

### 取消与超时统一使用标准 AbortSignal

建议移除命令内核与 `HostCommandCallOptions` / `HostCommandContext` 上的内置 `deadlineMs` 字段及 [define.ts](../../packages/commands/src/define.ts) 中的手写定时器桥接逻辑。仓库基线已为 Node ≥ 26，调用方直接使用标准 `AbortSignal.timeout(ms)` 与 `AbortSignal.any([...])`，触发的标准 `TimeoutError` `DOMException` 仍映射为命令的 `TimeoutError`。同时保留 `defineCommandSpec` 上的 `cli` 默认交互布局（由命令作者提供默认参数体验、允许载体覆盖）以及任意 JSON `output` schema 能力（协议特有包装如 MCP 的 `wrapOutput` 留在各自协议边界处理）。

## 调用时要固定什么

| 意图               | 入口                                                    | 插件同名重新登记后                   |
| ------------------ | ------------------------------------------------------- | ------------------------------------ |
| 使用当前成员       | `execute(address, input)`                               | 按地址找到当前实现                   |
| 确认静态规格一致   | `execute(def, input)`                                   | 同一规格对象可继续，规格已换则拒绝   |
| 只用选中时的登记   | PR #41 的 `capture(descriptor)` 与拟议的 `capture(def)` | 原引用失效，即使沿用同一规格对象     |
| 跨请求确认业务状态 | 提供方的计划标识和确认方法                              | 由提供方复核计划、实际状态和当前授权 |

捕获的登记引用只在本进程内使用。公开路径、清单摘要和脚本运行标识都无法代替业务计划。

## 让 capture 沿用 execute 的类型与 Result 边界

[CommandDef](../../packages/commands/src/pluxel/definition.ts) 虽然带有 `definition` 和 `name`，但 [CommandAddress](../../packages/commands/src/pluxel/directory.ts) 用 `[commandDefinitionBrand]?: never` 显式排除了静态定义。[execute 的两个重载](../../packages/commands/src/pluxel/service.ts) 因此能阻止错误输入落入动态签名。#41 只提供地址捕获并返回 `CommandPublication | undefined`，若直接套用到静态定义，会把“插件未启动（`CommandNotFoundError`）”和“规格漂移或热更失步（`PublicationGoneError`）”折叠成同一个 `undefined`。

**建议将 `capture` 的两条重载统一为 `Result` 返回契约，与 `Commands.execute` 保持一致：**

```ts
capture<I, O, C, E>(
	target: CommandDef<I, O, C, E>,
): Result<StaticCommandPublication<I, O, C, E>, CommandNotFoundError | PublicationGoneError>

capture(
	target: CommandAddress,
): Result<CommandPublication, CommandNotFoundError>
```

- **静态入口与捕获**。保留动态地址的品牌约束，运行时与 `execute` 共用 `readCommandDefinition` 识别和规格身份校验，不得退回地址查找。成员缺失返回 `CommandNotFoundError`，同名成员已换规格返回 `PublicationGoneError`。
- **强类型发布句柄**。保留动态 `CommandPublication`，新增 `StaticCommandPublication<I, O, C, E>`，其 `execute` 完整复用静态 `execute` 的输入、只读输出、领域错误与 `ContextCallArgs<NoInfer<C>, Entries>` 必传上下文元组约束。两者共享 `{ readonly descriptor: HostCommandDescriptor; readonly current: boolean }`，方便通用确认队列展示；由于 `execute` 对输入逆变，`StaticCommandPublication` 不会被误传给接受动态 `unknown` 输入的消费者。
- **私有登记身份**。[CommandDirectory.capture](../../packages/commands/src/pluxel/directory.ts) 直接捕获并比对私有的 `Member` 登记实例（`lookup() === member`），不再把 `member.descriptor` 对象引用唯一性当作隐式登记身份，避免未来缓存 `descriptor` 时破坏撤回判定。执行时核对登记身份，失效返回 `PublicationGoneError`，保留 #41 的撤回与已接纳结算语义。
- **发现**。动态选择器直接传 `capture(descriptor)`。旧描述只提供地址，按捕获时刻解析。确认界面展示捕获结果的描述。相同契约重新登记可能不推进 revision，不能依赖订阅判断引用仍然有效。

## 同样的审查原则用于其他 API

| 调用方已经持有         | 推荐用法                                                          | 应检查的重复信息                         |
| ---------------------- | ----------------------------------------------------------------- | ---------------------------------------- |
| 命令定义或子树         | `register(tree, handlers)`、`execute(def, input)`、`capture(def)` | 重写 owner、点路径或参数类型             |
| 静态定义，需要展示契约 | `describeCommand(def)`                                            | 为读取说明而遍历目录或重建 schema        |
| 对外 API 的叶子        | `defineCommandApi` 引用已有定义                                   | 重抄插件内部路径，混淆对外命名与内部身份 |
| 目录选择结果           | 直接传 descriptor                                                 | 拆开后重新组装地址                       |
| 宿主测试中的已知命令   | 对照 Commands 的静态调用能力检查测试助手                          | 测试助手迫使调用方降级为地址             |

优先检查[测试助手类型用例](../../packages/test/src/host.typecheck.ts)和[生命周期测试](../../packages/commands/tests/pluxel-lifecycle.test.ts)。专门验证动态目标、替换或错误地址的测试保留地址写法。对其他服务也先问调用方手里已有哪个对象，再判断哪些字段可以由框架可靠推导。序列化边界仍需要显式地址。

## 传输无关的 CommandGateway 与 Cap’n Web 单一 invoke 适配

Cap’n Web 的 HTTP batch、Promise pipelining（如把 `note.text` 传给下游）与远程数组 `.map()` 是 `RpcPromise` 的原生能力，**与“把命令树模拟成嵌套 `RpcTarget` 方法”正交**；公开路由、清单摘要、`catalog` 索引、上下文注入、输出安全校验和公开失败投影同样**与具体传输协议正交**。

**建议抽出零 Cap’n Web 依赖的传输无关层 `createCommandGateway(appApi, { catalog })`，并将 Cap’n Web 端点收敛为基于该网关的薄 `invoke(path, input)` 适配器，同时移除动态 `Group` 类、[static-api.ts](../../packages/commands/src/static-api.ts) 的秘密符号绕路与构建期原生 TS7 `.d.mts` 代码生成器（[sdk-types.ts](../../packages/rolldown/src/commands/sdk-types.ts)）。**

### 分层职责与路径去重规则

- **传输无关公开网关（`CommandGateway`）**。`createCommandGateway(appApi, { catalog })` 编译一次不可变的 `manifest`、`digest` 与可选的共享 `catalog`（`search` / `get` / `manifest` / `declarations`），并提供统一的 `gateway.invoke(directory, path, input, session)` 返回已过公开失败投影和输出安全校验的 `Result`。
  - **Cap’n Web 适配器**（`openCapnwebSession(gateway, directory, session)`）只做薄壳：把 `gateway.invoke` 的 `Result` 映成值/拒绝并按 `catalog` 开关挂载 `gateway.catalog`，获得原生 HTTP batch / WS / pipelining / `.map()`。
  - **MCP 适配器**直接基于同一个 `gateway` 提供工具投影与 `callTool` 执行（在 MCP 协议边界处理 `wrapOutput`），共用 `expectedDigest`、可信上下文与公开失败投影。
  - **同进程 Agent / 普通 HTTP JSON 入口**直接调 `gateway.invoke` 与 `gateway.catalog`，无需套一层 `RpcStub`。
- **`defineCommandApi` 决定公开路径**。应用显式编排需要对外暴露的静态命令树，各段沿用 `definePluginCommands` 的字符规则（`[A-Za-z0-9_-]+`，不含 `.`），使每个叶子唯一对应规范点分路径字符串（如 `'admin.notes.read'`、`'measure'`）。外部客户端面向稳定的业务路径，不耦合插件物理包名或类名。
- **拒绝重复挂载同一 `CommandDef`**。Host 目录层已禁止同插件重名和 fork 注册；`defineCommandApi` 同步拒绝将同一 `CommandDef` 在同一公开网关挂到多个路径，确保公开目录与 Agent/MCP 检索中每条命令只有一个权威路径（命令简写交由 CLI `shortcuts` 处理）。
- **路径空间与 RPC 网关方法彻底正交**。因为所有业务命令都经 `invoke(path, input)` 派发，Cap’n Web 网关自身只占用 `invoke` 和可选的 `catalog`，**不再需要在命令树中保留根段 `catalog` 或禁止 `RpcTarget`/`RpcStub`/`RpcPromise` 原型方法名**（`dup`、`then`、`map`、`toJSON` 都可作为命令段）；仅继续约束**返回值 JSON 字段**不撞 `RpcPromise.prototype`，保护 `note.text` 投影。
- **公开面与运行期授权分离**。从会话选项中移除每会话 `allow`（及动态 `#visibleDigest`）。不同受众（公开、管理、Agent）通过组合独立 `defineCommandApi` 与 `CommandGateway` 实现可见面隔离，各自拥有不可变 `manifest`、`digest` 和共享检索索引；运行期调用者裁决、资源作用域限制与中途撤销统一归 `permContext` 与 `session.signal`。

### 客户端类型：TypeBox 直推，对端零 Pluxel 依赖

由于 `PluginRef` 已让插件命令与 `appApi` 成为零插件实现依赖的纯契约模块，TypeBox Schema 本身就是精确的 TypeScript 类型，不再需要构建期跑原生 TS7 编译器把 TypeBox 重新展开一遍。

注意 Cap’n Web 的 `RpcStub<T>` 会在类型映射中擦除方法级泛型（无法在裸 `newHttpBatchRpcSession<T>` 上直接保留泛型 `invoke<Path>`）。客户端通过**零运行时开销**的类型视图把原生 `RpcStub` 窄化为强类型 `invoke<Path>(path, input)`（运行时直接返回原 `RpcStub`，零 Proxy、零 `async` 包装，完整保留 pipelining、`.map()` 与 `Symbol.dispose`）：

| 调用方                       | 类型与路径来源                                                                                     | 对端依赖                      |
| ---------------------------- | -------------------------------------------------------------------------------------------------- | ----------------------------- |
| 同仓 / 装纯契约包            | `import type { appApi }` 直接由 TypeBox 推导 `path`、`input`、`output` 与 `CommandApiErrors`       | 纯契约包 + `capnweb`          |
| 零 Pluxel 依赖的远端 TS 对端 | 一次调用 `rpc.catalog.declarations()` 拉回自包含 `.d.ts`（`CommandPaths` 映射 + `CommandClient`）  | **仅 `capnweb`**（零 Pluxel） |
| 机器消费 / 非 TS / MCP       | 一次调用 `rpc.catalog.manifest()` 获取完整 JSON Schema 清单与 `digest`                             | **仅 `capnweb`**（零 Pluxel） |
| 大规模目录自主 Agent         | `catalog.search` → 批量 `catalog.get({ paths })` 或 `catalog.declarations({ paths })` 获取局部签名 | **仅 `capnweb`**（零 Pluxel） |

**不向 `@pluxel/cli` 新增 `pluxel cmd` 同步或远端调用命令。** 远端发现、声明导出与执行全部属于 Command 服务端点自身的协议能力；对端只用 `capnweb` 即可一次性拉完整个端点的 JSON 清单或自包含 `.d.ts`，无需安装 Pluxel 的任何包。

[Agent 调用架构](AGENT_COMMANDS.md)定义 `gateway.catalog` 与每会话 `catalog` 能力开关、`catalog.declarations()` 的懒渲染与缓存、现有方法树/`describeCommands()`/`allow` 的迁移，以及条件决策的归属。

### 在一次请求中传递字段

假设应用通过 `defineCommandApi({ admin: { notes: { read: noteCommands.read } }, measure: noteCommands.size })` 暴露两条不重叠的命令。客户端通过零开销类型视图调用同一网关，上游失败直接传播，由调用边界用 `readCommandFailure` 解析统一的 `CommandRejectedError`。

```ts
import type { appApi } from './app-api.ts'
import {
	createCommandClient,
	readCommandFailure,
	type CommandApiErrors,
} from '@pluxel/commands/capnweb'
import { newHttpBatchRpcSession } from 'capnweb'

export async function measureNote(request: Request, id: string) {
	using rpc = createCommandClient<typeof appApi>(newHttpBatchRpcSession(request))
	try {
		using note = rpc.invoke('admin.notes.read', { id })
		return await rpc.invoke('measure', { text: note.text })
	} catch (error) {
		const failure = readCommandFailure<CommandApiErrors<typeof appApi>['admin.notes.read']>(error)
		if (failure?._tag !== 'CommandRejectedError' || failure.reason !== 'note_not_found') throw error
		return null
	}
}
```

先构造依赖关系，最后等待需要的结果。独立调用也可在同一批发出，按需用 `Promise.allSettled` 收集各自结果。依赖服务端当前状态的业务判断放在命令处理器内。需要用户或外部系统决定时，再发起下一批。单 `invoke` 网关不再有中间分组 stub 需要释放；若未来确有按子树局部取消的需求，再评估显式 `scope` 能力而不默认给每层分组建类。

- 上游失败会拒绝依赖它的调用。独立写入可能已经生效，HTTP batch 不承诺事务、回滚或按书写顺序完成。需要原子性的操作由业务命令持有事务。
- 下游等依赖就绪后仍须检查会话取消状态、契约摘要、可信上下文、业务授权与输入。端点清单摘要只能校验契约变化，无法固定某次登记。跨请求审批继续使用服务端计划和业务复核。
- 客户端包装与沙盒辅助函数必须保持同步并原样返回原生 `RpcPromise`；逐条 await、转 JSON 或用 `async` 包装都会提前取值，破坏 pipelining 与 `.map()`。当前远程 CLI 的单次执行接口没有提供跨命令编排。

### 远程调用的现有证据与缺口

[HTTP 集成测试](../../packages/commands/tests/command-export.test.ts)已验证一次发现加一次依赖调用共两次请求，以及上游领域错误传播。[适配器测试](../../packages/commands/tests/capnweb.test.ts)覆盖等待期间权限变化。切换为单 `invoke` 网关后，补充独立调用部分失败、上游失败时下游业务调用次数为零、`createCommandClient` 保留 pipelining 与 `.map()`、以及仅装 `capnweb` 的对端通过 `rpc.catalog.declarations()` 一次拉取自包含 `.d.ts` 并完成类型检查与调用。Agent 的执行路径、远端检索和沙盒接入见[Agent 调用 Commands](AGENT_COMMANDS.md)。

## 静态定义的落地与验收

1. **统一 `PluginRef` 归属并锁定类型与身份。** 迁移 `definePluginCommands` 为单一 `PluginRef<Owner>` 签名，验证同文件声明、`./commands` 纯契约子路径与零插件实现加载，且拒绝伪造普通对象。测试 `capture` 的错误字段、遗漏必需上下文、错误输出访问均编译失败，合法调用保留领域错误；覆盖缺席（`CommandNotFoundError`）、同地址不同规格（`PublicationGoneError`）、同规格重新登记、私有 `Member` 身份比对、捕获后撤回和已接纳调用结算。
2. **让真实消费者验证导出。** 以 PackageManager 的 `./commands` 与根入口再导出验证对象身份、构建产物类型与确认操作，以动态工具选择器验证描述捕获。同步公开指南，静态示例优先，动态示例从目录选择开始。官方插件修改在插件子仓完成。
3. **落地 `CommandGateway`、单 `invoke` 适配、TypeBox 直推与 `catalog.declarations()`。** 抽出零 Cap’n Web 依赖的 `createCommandGateway(appApi, { catalog })` 供 Cap’n Web（`openCapnwebSession`）、MCP（工具投影与 `callTool`）及同进程执行器共用；在 `defineCommandApi` 中校验段字符与重复 `CommandDef`，移除动态 `Group` 类、`allow`、`#visibleDigest`、`static-api.ts` 符号绕路与构建期原生 TS7 `sdk-types.ts` 生成器；验证 `createCommandClient` 零运行时开销并保留 `Unstubify` 入参检查、原生 `RpcPromise` pipelining 与 `.map()`，验证仅依赖 `capnweb` 的独立工程能直接消费 `rpc.catalog.declarations()` 返回的 `.d.ts`（零 `@pluxel/*` 依赖），不向 `@pluxel/cli` 新增 `cmd` 子命令。
4. **验证统一失败协议、超时信号与测试迁移。** 界面能区分命令下线、规格漂移、确认失效、输入错误与业务计划过期。检查 `errorReasons` 自动进入描述符、`commands.json`、`contractHash` 与 `catalog.get`，并验证声明式 `TaggedError` 与通用 `CommandRejectedError` 在 wire 上统一为 `CommandRejectedError`（升级兼容无破坏）。移除 `deadlineMs`，以 `AbortSignal.timeout` 验证 `TimeoutError` 映射。检查 `packages/test` 命令助手对静态定义的支持，并将既有 `allow` 受众隔离与中途撤销用例分别迁至独立 `defineCommandApi` 网关与 `permContext` / `signal`。超时后不自动重放有副作用的操作。
