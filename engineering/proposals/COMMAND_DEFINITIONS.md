# Commands 的静态定义与远程调用

[架构总览与 Agent 调用](AGENT_COMMANDS.md)说明公开方法如何被发现和执行。本页讨论插件作者、静态调用方与应用装配的契约。以 [Commands 当前边界](../COMMANDS.md) 和 [PR #41 的登记捕获](https://github.com/PluxelJS/pluxel/pull/41) 为基础。下文的静态捕获、导出检查和类型约束均为提案。

## 调用方应当能从补全找到命令

已知提供方时，调用方从插件包导入命令树，沿属性选择操作。只调用命令的文件连 Plugin 类都不用导入。以 [PackageManager](../../plugins/package-manager/src/index.ts) 已导出的命令树为例，下面的函数接收 Host 提供的 Commands 服务和确认界面。

```ts
import type { Commands } from '@pluxel/commands/pluxel'
import { packageManagerCommands } from '@pluxel/plugin-package-manager'

async function confirmPlan(
	commands: Commands,
	planId: string,
	approve: (planId: string) => Promise<boolean>,
) {
	const selected = commands.capture(packageManagerCommands.confirm)
	if (!selected) throw new Error('安装确认命令已下线，请刷新')
	if (!(await approve(planId))) return
	const result = await selected.execute({ planId })
	if (result.isErr()) throw result.error
	return result.value
}
```

立即调用沿用 `commands.execute(packageManagerCommands.confirm, { planId })`。两条路径共享输入、输出、上下文和错误推导。确认期间若登记被替换，界面要求用户重新选择。安装计划是否仍然适用继续由业务层复核。

## 哪些命令必须 export

**建议要求可复用插件包对外承诺的静态命令从包入口导出命令树。** 消费方应能从导出 Plugin 的同一入口发现它。已有明确契约子路径的包可从该路径导出，并在插件入口文档标明。树的叶子通过属性访问，无需逐条新增具名导出。沿用已有名称，新树推荐按业务命名，如 `noteCommands`。

| 场景                                 | 提供方责任                                                   | 调用方依据                             |
| ------------------------------------ | ------------------------------------------------------------ | -------------------------------------- |
| 包提供给其他插件或应用编排的固定命令 | 导出归属到 Plugin 的同一棵树，包括配置决定是否登记的固定叶子 | 导入定义，处理运行时缺席               |
| Part 在多个 Plugin 中复用            | 需要跨模块组装时导出规格树，由宿主包导出归属后的公开命令     | 使用宿主命令树，避免重复填写 Part 前缀 |
| 应用内部登记、测试夹具               | 无需扩大包的公开面                                           | 本地定义                               |
| 运行时发现的第三方能力               | 目录提供描述，消费者无需安装提供方源码                       | 直接使用选中的 descriptor              |
| 跨进程调用                           | 应用用 `defineCommandApi` 选择暴露范围，生成客户端和清单     | SDK 或清单里的路径                     |

模块导出、Host 当前登记、远程暴露和执行授权是四件独立的事。未导出的登记仍可能出现在本地目录。导出整棵树也不应自动将所有叶子开放给远程调用方。

### 如何执行这条规则

1. 首先给对外承诺静态命令的包写消费者测试。从包名导入树，检查构建产物的 JS 和声明文件，覆盖推导与真实登记调用。只从源码相对路径导入会漏掉入口丢失。
2. 用 PackageManager 验证根入口、开发期 HMR 入口与构建入口在各自环境内都能完成登记和调用。再导出应保留原对象，禁止按相同 schema 重建另一棵树。当前定义持有 owner，拆分子路径前先验证依赖图和对象身份。
3. 对明确作为公共契约的树，评估在插件包检查里追踪其导出链，支持具名再导出和子路径。诊断指向定义位置与缺失的入口。仅凭 `register` 无法判定对外承诺，未知情况交给消费者测试。运行时不扫描模块、不补导出。

待决策的是如何标识包承诺的静态命令集合。先用消费者测试列出实际承诺，等多个包出现重复维护成本再考虑统一声明。不要让提供方再抄一份字符串命令清单。

## 调用时要固定什么

| 意图               | 入口                                                    | 插件同名重新登记后                   |
| ------------------ | ------------------------------------------------------- | ------------------------------------ |
| 使用当前成员       | `execute(address, input)`                               | 按地址找到当前实现                   |
| 确认静态规格一致   | `execute(def, input)`                                   | 同一规格对象可继续，规格已换则拒绝   |
| 只用选中时的登记   | PR #41 的 `capture(descriptor)` 与拟议的 `capture(def)` | 原引用失效，即使沿用同一规格对象     |
| 跨请求确认业务状态 | 提供方的计划标识和确认方法                              | 由提供方复核计划、实际状态和当前授权 |

捕获的登记引用只在本进程内使用。公开路径、清单摘要和脚本运行标识都无法代替业务计划。

## 让 capture 沿用 execute 的类型边界

[CommandDef](../../packages/commands/src/pluxel/definition.ts) 虽然带有 `definition` 和 `name`，但 [CommandAddress](../../packages/commands/src/pluxel/directory.ts) 用 `[commandDefinitionBrand]?: never` 显式排除了静态定义。[execute 的两个重载](../../packages/commands/src/pluxel/service.ts) 因此能阻止错误输入落入动态签名。#41 只提供地址捕获，调用方若手动拆出地址就会丢掉规格身份和类型推导。

- **静态入口**。给 `capture` 增加接受 `CommandDef` 的重载。保留动态地址的品牌约束，运行时与 `execute` 共用定义识别逻辑。不要把静态定义强转成地址。
- **捕获**。沿用 `execute(def)` 的定义识别和规格身份检查。建议静态目标缺席或规格已变时返回 `undefined`，含义为当前没有匹配的登记。不得退回地址查找。若真实界面需要区分两种原因，再评估结构化失败。
- **执行**。泛型 `CommandPublication` 复用静态调用的输入、只读输出、领域错误与必需上下文约束。执行时核对登记身份，失效返回 `PublicationGoneError`。保留 #41 的动态签名和撤回语义。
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

## 用 Cap’n Web 组合远程调用

建议同一应用端点、同一会话内的远程调用统一使用 Cap’n Web 的方法树、HTTP batch 和 promise pipelining。首轮不增加 `commands.batch`、`$ref` 表达式或第二套远程序列化格式。本地调用保留 Commands 的 Result、可信上下文和登记生命周期。跨进程传递公开路径和参数，静态定义对象留在服务端。

| 调用方     | 选择方法的依据                                                    |
| ---------- | ----------------------------------------------------------------- |
| 同仓客户端 | 用类型导入推导公开 API，运行时只连接端点                          |
| 跨仓客户端 | 从生成的 `commands.d.mts` 导入类型，无需加载插件实现              |
| 动态 CLI   | 从离线清单或拟议的 `api.catalog` 取 path，按段访问 RPC 方法树     |
| 服务端     | `defineCommandApi` 将公开路径映射到静态定义，每次调用经 Host 执行 |

[Agent 调用架构](AGENT_COMMANDS.md)定义应用公开根段 `catalog` 的保留规则、现有发现方法的迁移与条件决策的归属。

### 在一次请求中传递字段

沿用[公开示例](../../docs/plugin-development/commands.md)的 AppCommands 和请求。失败向调用方传播，由调用边界解析领域错误。

```ts
import type { AppCommands } from './commands.mjs'
import { newHttpBatchRpcSession } from 'capnweb'

export async function measureNote(request: Request, id: string) {
	using api = newHttpBatchRpcSession<AppCommands>(request)
	using note = api.admin.notes.read({ id })
	return await api.measure({ text: note.text })
}
```

先构造依赖关系，最后等待需要的结果。独立调用也可在同一批发出，按需用 `Promise.allSettled` 收集各自结果。依赖服务端当前状态的业务判断放在命令处理器内。需要用户或外部系统决定时，再发起下一批。动态发现需要先取得候选方法，一次往返只计算已知路径后的业务调用。

- 上游失败会拒绝依赖它的调用。独立写入可能已经生效，HTTP batch 不承诺事务、回滚或按书写顺序完成。需要原子性的操作由业务命令持有事务。
- 下游等依赖就绪后仍须检查可见性、上下文与输入。会话清单摘要只能校验契约变化，无法固定某次登记。跨请求审批继续使用服务端计划和业务复核。
- 动态调用方若需要组合能力，先验证能否在同一会话保留原生 RPC 返回引用。逐条 await、转 JSON 或用 async 包装返回引用都会提前取值。当前远程 CLI 的单次执行接口没有提供跨命令编排。

### 远程调用的现有证据与缺口

[HTTP 集成测试](../../packages/commands/tests/command-export.test.ts)已验证一次发现加一次依赖调用共两次请求，以及上游领域错误传播。[适配器测试](../../packages/commands/tests/capnweb.test.ts)覆盖等待期间权限变化。下一步补充独立调用部分失败、上游失败时下游业务调用次数为零、动态清单路径组合和单次请求计数。Agent 的执行路径、远端检索和沙盒接入见[Agent 调用 Commands](AGENT_COMMANDS.md)。

## 静态定义的落地与验收

1. **先锁定类型与身份。** 测试错误字段、遗漏必需上下文、错误输出访问均编译失败，合法调用保留领域错误。覆盖同地址不同规格、同规格重新登记、捕获前已替换、捕获后撤回和已接纳调用结算。
2. **让真实消费者验证导出。** 以 PackageManager 的确认操作验证包入口与类型，以动态工具选择器验证描述捕获。同步公开指南，静态示例优先，动态示例从目录选择开始。官方插件修改在插件子仓完成。
3. **验证失败反馈。** 界面能区分命令下线、确认失效、输入错误与业务计划过期。检查 CLI、Agent、RPC 是否保留可用的字段路径和错误标签。超时后不自动重放有副作用的操作。
4. **按使用证据继续简化。** 若内联规格能无歧义地区分子树并保持推导，再评估省略 `defineCommandSpec`。若多处重复绑定整树，先核对现有 SDK 能否满足，再决定是否增加客户端入口。
