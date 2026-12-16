# Commands 与 Agent 调用架构

**设计方向已选定，新增接口尚未交付。** 插件声明命令，应用组合公开路径，Agent 按需发现签名（或本地编码时一次拉全量）并提交代码，业务方法用可信 caller 对实际资源裁决。模型发起的业务命令统一经 Cap’n Web 单一 `invoke(path, input)` 网关执行。

## 架构与交付状态

```text
静态命令树  defineCommandSpec → definePluginCommands(PluginRef, tree)
  ├─ 插件登记实现  register → Host 目录 → 处理器
  └─ 传输无关网关  defineCommandApi → createCommandGateway（Manifest、catalog、invoke）
                    ├─ Cap’n Web 薄壳  openCapnwebSession（HTTP batch / WS / pipelining）
                    ├─ MCP 适配器      工具投影 + callTool（边界内处理 wrapOutput）
                    └─ 同进程执行器    直接调用 gateway.catalog / gateway.invoke

按需发现  用户任务 → catalog.search / get / declarations（或一次拉取全量）
执行代码  模型提交代码和输入 → 沙盒调用 rpc.invoke(path, input) → Cap’n Web 网关
业务执行  网关 → Host 目录核对规格 → 处理器按 caller 裁决 → 业务值或统一 CommandRejectedError
```

| 从哪里开始                                                  | 当前可用                                                   | 这轮提案增加或重构什么                                                                                      |
| ----------------------------------------------------------- | ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| [插件声明与调用](../../docs/plugin-development/commands.md) | 静态定义、登记、直接执行与本地目录                         | [`PluginRef` 统一归属、纯契约子路径、静态捕获、统一 `AbortSignal` 与 wire 业务拒绝](COMMAND_DEFINITIONS.md) |
| [应用接入](../COMMANDS.md)                                  | 公开方法树、SDK、Manifest、全量发现、HTTP batch 与字段传递 | 传输无关 `CommandGateway`、单 `invoke` 适配、TypeBox 直推（移除 TS7 生成器）、`catalog`、移除 `allow`       |
| [Host 自动化](../AGENT_WORKFLOW.md)                         | 开发者脚本、ScriptSdk、运行回执与取消                      | 模型代码使用隔离执行环境，只获得业务 `invoke` 能力与输入                                                    |
| [执行后端](AGENT_WORKFLOW.md)                               | 已有开发脚本的后端实验                                     | 单独验证沙盒回连和 RPC 引用传递                                                                             |

目录有两种。Host 目录记录已提交的登记，回答此刻由谁执行。公开目录来自应用静态契约，回答客户端能写哪些调用。插件临时下线时，签名仍然可以被检索到。执行结果以 Host 接纳时的状态为准。

模型通常只需要检索、查签名和执行代码三个动作。检索可以由 Agent 在启动沙盒前完成。常用快捷工具可以预置一段经过评审的调用代码，走同一会话和审批流程。不得另行直接调用插件实例或给每条命令生成模型工具。模型无需为固定动作反复生成相同代码。

范围限定在 Agent 发起的业务命令。宿主负责运行、取消、授权和审批。普通插件内部协作、[开发者脚本](../../docs/development/scripts.md)、外部 MCP 客户端保留各自入口。具备 Host 管理权限的 ScriptSdk 不注入模型代码。

## 从用户请求到执行结果

用户问“weekly 笔记的长度是多少”。Agent 不知道应用把读取命令挂在哪个分组。以[笔记公开 API](../../docs/plugin-development/commands.md)为例，应用将 `noteCommands.read` 挂到 `'admin.notes.read'`，将 `noteCommands.size` 挂到 `'measure'`（同一 `CommandDef` 不重复挂载）。

1. Agent 宿主检索“笔记 长度”，从候选中取得两条命令的调用签名。若签名已知，直接进入下一步。
2. 模型提交下面的函数体和输入 `{ "id": "weekly" }`。执行器注入本次运行的 `rpc`（只含 `invoke` 业务能力）和 `input`。
3. 端点将读取结果的 `text` 字段通过 Cap’n Web 原生 pipelining 交给 `'measure'`。成功时模型只拿到长度。读取被拒绝时，长度计算不会执行，执行器向模型交付公开失败。

```ts
using note = rpc.invoke('admin.notes.read', { id: input.id })
return await rpc.invoke('measure', { text: note.text })
```

### 远端请求预算

| 已知信息                   | 发现请求                                | 业务请求        |
| -------------------------- | --------------------------------------- | --------------- |
| 已有契约包或本地已拉取声明 | 跳过                                    | 一次 HTTP batch |
| 知道路径，缺少签名         | 一次批量 `catalog.get` / `declarations` | 一次 HTTP batch |
| 只知道任务                 | 一次 `catalog.search`，可附带前几项详情 | 一次 HTTP batch |
| 候选太多或签名超出预算     | 搜索后按选中路径补取                    | 一次 HTTP batch |

表中只计算与业务端点的通信，假定同一端点且依赖可以直接投影。中间正文无需交给模型。若沙盒先 await 正文再自行处理，正文会进入沙盒。跨网络的顺序 await 仍会增加往返。依赖投影省去中间往返，最终结果仍需一次往返，服务端仍按依赖等待。

## 远端发现与全量契约拉取

### 网关发现能力 catalog（与业务路径正交，对端零 Pluxel 依赖）

因为所有业务命令统一经 `rpc.invoke(path, input)` 调用，`catalog` 直接作为网关 `RpcTarget` 上的独立兄弟属性，**不再占用或保留命令路径的任何根段**，业务命令段也无需避开 `RpcTarget`/`RpcStub`/`RpcPromise` 原型方法名。公开路径段沿用 `[A-Za-z0-9_-]+` 字符规则（不含 `.`），因此公开路径唯一对应点分字符串（如 `'admin.notes.read'`）。

**这套发现与拉取能力完全归属 Command 服务本身，不向 `@pluxel/cli` 新增 `cmd` 子命令。** 远端对端只需 `capnweb`，无需安装任何 `@pluxel/*` 包。

**能力分层：**

- `createCommandGateway(appApi, { catalog?: boolean | CommandCatalogOptions })` 独立于 Cap’n Web：在启用 `catalog` 时于网关编译期构建一份共享静态索引，直接公开本地只读接口 `gateway.catalog`（关闭时不建索引、零运行成本）和传输无关执行入口 `gateway.invoke(directory, path, input, session)`。同进程 Agent 宿主直接调用 `gateway.catalog` 与 `gateway.invoke`，无需经过 RPC 或 `RpcStub`；MCP 适配器同样直接复用该网关。
- `openCapnwebSession(gateway, directory, { context?, signal?, expectedDigest?, catalog?: boolean })` 为每次认证会话打开极薄的 Cap’n Web `RpcTarget` 壳，并按会话决定是否挂载 `rpc.catalog`。网关启用 `catalog` 时会话默认挂载；移交模型执行沙盒时显式传 `catalog: false`，脚本只拿到 `rpc.invoke`。网关未启用 `catalog` 时传 `catalog: true` 立即拒绝。

以下是四个独立的拟议调用（`gateway.catalog` 与 `rpc.catalog` 共享同一签名）。大规模目录的自主 Agent 按需用前两个；本地开发、外部对端或 Coding Agent 可直接用后两个一次性拉完整个网关：

```ts
await rpc.catalog.search({ query: '笔记 长度', limit: 5, includeDetails: 2 })
await rpc.catalog.get({ paths: ['admin.notes.read', 'measure'] })
await rpc.catalog.manifest()
await rpc.catalog.declarations() // 也可传 { paths: ['admin.notes.read', 'measure'] } 只取局部
```

- **搜索**返回有序的 `items` 和 `hasMore`。每项仅含规范点分 `path`、短描述、已有行为提示与 `contractHash`。可选 `prefix`（如 `'admin.notes'`）按完整路径前缀过滤，省略时跨组查找，允许只给 `prefix` 浏览分组。`includeDetails` 指定为前几项附带详情，受响应字节上限约束；未附带的详情由精确查询补齐。
- **精确查询**接收 `{ paths: readonly string[] }`，按输入顺序逐项返回显式判别联合，不以 `undefined` 掩盖缺失或静默截断大 schema：
  ```ts
  type CommandCatalogGetItem =
  	| {
  			readonly status: 'ok'
  			readonly path: string
  			readonly command: CommandManifestMember
  	  }
  	| { readonly status: 'not_found'; readonly path: string }
  	| {
  			readonly status: 'too_large'
  			readonly path: string
  			readonly bytes: number
  			readonly maxBytes: number
  	  }
  ```
  `command` 复用 [Manifest 条目](../../packages/commands/src/adapters/manifest.ts) 的结构化 JSON 字段（输入输出 JSON Schema、`requiredContexts` 与自动提取的 `errorReasons`）。JSON 是机器唯一事实，同时服务入参校验、MCP 投影与声明渲染。完整的领域错误 `details` 类型留在 TypeScript 契约入口的 TypeBox / `CommandApiErrors` 中，不另建错误 Schema DSL。
- **一次性拉取全量声明（`catalog.declarations`）**。返回 `{ digest, declarations }`：服务端直接从已校验的封闭 JSON Schema 词表（[wire-schema.ts](../../packages/commands/src/wire-schema.ts)）纯字符串渲染出 100% 自包含的 `.d.ts`（仅 `import type { RpcStub, RpcTarget } from 'capnweb'`，包含 `CommandPaths` 映射表与 `CommandClient` 类型），零 TS 编译器依赖；省略 `paths` 时对整个端点懒渲染并缓存一次，传 `{ paths }` 时只渲染命中的局部路径。对端无需装任何 Pluxel 包即可一次拉完写代码，也可按 `digest` 跳过未变更新；受响应字节上限约束，超大规模端点超出上限时明确提示改按 `{ paths }` 拉取。
- **资源上限**由端点约束查询长度、候选数、精确路径数和响应字节数。搜索拒绝未知参数，精确查询拒绝空 `paths` 和无效路径。首轮通过实测选默认值。

**迁移范围。** [当前端点](../../packages/commands/src/adapters/capnweb.ts)把公开面与 Cap’n Web 耦合在一起，使用模拟方法树、`discovery: true`、根方法 `describeCommands()`、`CommandDomainError` 外壳与构建期 TS7 `.d.mts` 生成器。实施时拆出传输无关的 `createCommandGateway`，统一迁至薄 Cap’n Web `openCapnwebSession`（单 `invoke` + 可选 `catalog`）、MCP 网关复用、wire 统一 `CommandRejectedError` 与 `AbortSignal.timeout`，同步更新静态 API 校验、[清单读写](../../packages/commands/src/adapters/manifest.ts)、客户端 `createCommandClient`、既有测试与公开示例，不保留旧选项、旧根方法、旧 `CommandDomainError` 外壳或构建期 TS7 展开器，也不向 `@pluxel/cli` 新增 `cmd` 命令。

### 索引和排序

端点编译时从公开清单构建精确路径索引和文本倒排索引。沿用公开路径，避免暴露插件内部名。精确查找不遍历全量清单。文本检索拆分英文驼峰和分隔符，中文先验证相邻双字匹配与单字回退。查询词允许部分命中，优先覆盖更多词，再按完整路径、末段、路径前缀、描述匹配排序，同分按路径稳定排序。用真实中英文任务测量漏召回，再判断是否值得引入语义检索。

索引随端点重编译替换。同一端点版本的公开索引与契约详情可跨运行共享，按公开路径查找。`contractHash` 用于契约比较，描述变化可能不改变它。不能用它标识登记、缓存所有展示内容或跨会话授予权限。避免为每次局部搜索计算全量清单摘要。需要 `expectedDigest` 的连接保留既有校验语义。

## 从签名到调用

契约已知时直接调用 `rpc.invoke(path, input)`。若任务只需返回正文片段，脚本可以在沙盒内处理读取结果。

```ts
const note = await rpc.invoke('admin.notes.read', { id: input.id })
return { preview: note.text.slice(0, 80) }
```

- **定位命令**。契约详情保留规范点分 `path`。面向模型的签名由 `catalog.declarations({ paths })`（或其背后的封闭 JSON Schema 渲染器）直接生成，对应 `rpc.invoke(path, input)` 写法，不再存在连字符属性转义（`['read-note']`）或原型保留字冲突。
- **传参**。第二参数固定为一个业务输入对象，无参传 `{}`。调用主体、取消与超时（统一由 `AbortSignal` / `AbortSignal.timeout` 表达）以及连接由宿主持有。业务输入作为数据传入，避免把用户内容拼进源码。
- **结果**。成功直接得到业务 JSON 值（`RpcPromise` 解析后），返回值对象字段继续遵循不与 `RpcPromise.prototype` 冲突的校验，保证字段 pipeline 投影安全。脚本只返回所需的 JSON。执行器在会话关闭前等待返回值结算，不允许把远程引用、未结算调用或异常对象当作结果交给模型。
- **失败**。默认让拒绝传播至执行器，由执行器用 `readCommandFailure` 提取公开失败。无法识别时保留执行或传输失败类别。脚本仅在能恢复或任务允许部分成功时捕获。一次拒绝可能来自上游，不能仅凭最后一个 await 判断失败调用。

### 先表达业务意图，再组合远程调用

能否在收到结果前写出下一步调用，决定能否放进同一条 pipeline。普通 JavaScript 可以根据已知的本地输入选择操作。尚未解析的远程引用不能用于判断真实值，直接写 `if (user)` 判断的是代理对象。

| 操作                         | 同批表达方式                                                                                                 |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------ |
| 连续调用、取字段、传递上游值 | 持有 `rpc.invoke(...)` 返回的原生 `RpcPromise`，将字段投影（如 `note.text`）直接作为下游 `invoke` 的入参字段 |
| 多个独立查询                 | 先发起多次 `rpc.invoke(...)`，再用 `Promise.all` 或 `Promise.allSettled` 收集结果。不保证同时完成或整体回滚  |
| 远程数组投影                 | 在 await 前调用原生 `.map()`，回调内同步调用 `rpc.invoke(...)` 并构造字段投影                                |
| 依据远程状态选择写操作       | 命令处理器读取真实状态，在业务边界内完成判断、权限检查与写入                                                 |
| 需要用户选择或外部信息       | 等待必要结果，取得决策后发起新的调用，提交时复核状态                                                         |

以下两个例子使用假设的业务契约。第一个用远程数组中的 `id` 查询详情，整条链路仍在一次 HTTP POST 内完成。

```ts
using users = rpc.invoke('users.list', {})
return await users.map((user) => rpc.invoke('users.profile', { id: user.id }).name)
```

原生 `map` 回调在调用方用占位值构造操作，服务端按元素应用。回调中不能用占位值执行 `if`、三元判断、任意计算或原生 `async` 回调。一次请求仍可能触发大量读取，若已有批量查询或需要限制数据量，优先选用对应的业务命令。

第二个例子的意图是“按邮箱登记用户，已有用户则更新显示名”。由一个命令维护这条业务规则。

```ts
return await rpc.invoke('users.upsert', { email: input.email, displayName: input.displayName })
```

命令规定唯一键、允许更新的字段、创建与更新各自的授权、并发冲突处理以及返回的实际动作。提供方用存储层支持的原子操作或事务维护一致性。若用户只授权更新，调用只允许更新的命令，缺失时明确失败。不要为省一次往返扩大写入范围。框架无需通用条件 DSL。

执行器负责释放根会话，脚本释放自己长期持有的返回值引用。超时或断线后，已提交的写入可能已生效。先根据业务回执查询状态，禁止自动重放整段脚本。

## 全部公开命令可检索，执行时由 caller 裁决

同一版本的 `defineCommandApi` 决定唯一的公开目录。**建议从 [CommandSessionOptions](../../packages/commands/src/adapters/capnweb.ts) 中移除每会话的 `allow` 过滤器和动态 `#visibleDigest`。** 所有连接到同一端点的调用者在相同查询下得到相同的候选、排序、详情、`hasMore` 与 `digest`。搜索按相关性直接取前几项，发现与精确查询均不访问权限引擎。按需返回摘要只为控制传输量。插件内部未发布的方法不属于这个目录。

- **不同受众的可见面隔离**由多个 `defineCommandApi` 静态组合完成（如公开端点、管理端点、Agent 端点），每个端点独立编译并各自拥有不可变 `manifest`、`digest` 与共享 `catalog` 索引，不再出现离线 `commands.json` 摘要与会话可见摘要脱节的问题。
- **运行期授权与中途撤销**沿用[现有权限边界](../COMMANDS.md)。可信入口用 `permContext.of(caller)` 传入主体，沙盒不能指定主体；会话撤销通过 `signal` 传播。受保护的方法声明 `context: { caller: permContext }`，取得实际目标后在读写前裁决。迁移既有调用方与测试时，将路径隔离用例迁至独立 `defineCommandApi` 端点，将执行中权限撤回用例迁至 `permContext` 与 `signal`。若未来确有 scoped API key 或单次 Agent 运行需要不改插件的路径级执行限制，只新增纯执行期的 `authorize` 钩子并在拒绝时返回 `ForbiddenError`，绝不改写 `catalog`、`manifest` 或 `digest`。

例如 Alice 搜到 `reports.read`，可以读项目 A，不能读项目 B。处理器用 `caller.with(Reports.perms.scopes.project, project)` 取得作用域，再按[报表用例](../../packages/services/tests/services/command-permissions.test.ts)检查读取动作。拒绝 B 不影响搜索，也不影响读取 A。授权改变后再次执行按新的业务裁决处理，无需重建索引。

### 让 Agent 解释执行结果

[Cap’n Web 失败映射](../../packages/commands/src/adapters/failure.ts)保留 `ForbiddenError` 的标签和公开消息。业务方法能明确指出所需权限时，在消息中说明动作与可公开的资源范围。Agent 根据实际失败反馈，不从目录或方法名猜测角色和权限。

| 执行反馈                                         | Agent 向用户说明                                     |
| ------------------------------------------------ | ---------------------------------------------------- |
| 业务明确拒绝读取项目 B 的报表                    | 你没有项目 B 的报表读取权限。                        |
| 只返回通用的 `ForbiddenError`                    | 当前身份无权执行这次操作。                           |
| `ContextRequiredError`                           | 本次调用缺少必要上下文。                             |
| `CommandNotFoundError` 或 `PublicationGoneError` | 命令当前不可用或已变更，需要刷新契约或检查服务状态。 |

不得为了探测权限试执行写操作。多步脚本中按实际失败的步骤解释拒绝，无法定位时保留原始公开原因。

## 沙盒如何接入同一个 invoke 网关

Host 持有本次运行及其超时信号（`AbortSignal.timeout`）。Agent 根据执行环境选择连接。检索发生在沙盒外时，同进程宿主直接读取 `gateway.catalog`，远端宿主打开 `catalog: true` 会话；移交沙盒的业务会话默认传 `catalog: false`，脚本只接收提供 `invoke` 的 `rpc` 和业务输入。检索与执行指向同一个 `CommandGateway`，即使它们发生在不同连接上。

| 执行环境                            | 如何取得 rpc                                                     | 需要验证的边界                                                       |
| ----------------------------------- | ---------------------------------------------------------------- | -------------------------------------------------------------------- |
| 同进程可信执行器                    | 直接调 `gateway.invoke` 或从 `openCapnwebSession` 创建 `RpcStub` | 无 HTTP，结束时释放引用。Stub 本身不提供隔离                         |
| 已有能传递 Cap’n Web 引用的双向会话 | 通过该会话把受限目标交给执行器，接收方取得代理                   | 双向调用、引用寿命、断开与取消。不能假定任意 Worker 支持透传         |
| 独立沙盒，能主动连接 Host           | 沙盒执行器回连 Host 提供的本次运行端点，建立 Cap’n Web 会话      | 执行器管理连接，模型代码无需持久凭据。需要多轮外部决策时可复用长连接 |
| 仅支持 HTTP                         | 一次运行只提交一批，执行器为该批创建独立 RPC session             | 可预先表达的调用在同一批完成，等待外部决定后再发新批次               |

普通 JSON、结构化克隆和不同 RPC 框架的远程对象没有通用的引用互通保证。连接适配器应先报告支持的模式。若隔离环境既不能接收引用也不能回连，明确报告执行环境不支持，禁止回退到宿主进程运行模型代码。

运行结束、取消、超时或授权撤回时，Host 关闭新调用接纳，向相关会话传播取消，释放代理并跟踪在途调用结算。单个 HTTP 请求结束只释放本批资源。网络断开后写入结果可能未知，按业务回执查询。重连不能复用旧引用或自动重放写入。审批跨运行时由服务端复核业务计划。

## 如何区分脚本失败和业务已经提交

例如创建订单成功、发送通知失败。用户需要知道订单是否创建，重新运行整段代码可能重复下单。[Host 脚本回执](../AGENT_WORKFLOW.md#运行身份失败和预算)用于找回运行，[调用事件](../../packages/commands/src/pluxel/service.ts)提供开始、完成和耗时，订单是否创建仍由业务回执证明。

建议先用运行标识关联调用事件，验证同一路径并发两次、一次成功一次失败时能否准确归因。缺乏关联信息时保留未知状态。若证明确有需要，再引入逐次调用标识。避免将完整输入输出抄入事件，也不把事件当成持久业务凭据。

## 先验证哪些设计

1. **单 `invoke` 网关、能力开关与检索成本**。验证 `catalog` 与业务路径完全正交（命令段可使用 `catalog`、`map`、`dup`、`read-note` 等任意合法段，仅校验返回值字段不撞 `RpcPromise.prototype`）；关闭 `catalog` 时无索引构建开销且会话传 `catalog: true` 立即拒绝，开启时沙盒传 `catalog: false` 不暴露 `rpc.catalog`。验证 `get({ paths })` 的 `ok` / `not_found` / `too_large` 三态结果、`errorReasons` 进入清单与 `contractHash`，以及仅依赖 `capnweb` 的独立工程通过 `rpc.catalog.declarations()` 一次拉取全量（或按 `{ paths }` 局部拉取）自包含 `.d.ts` 并通过类型检查（零 `@pluxel/*` 依赖）。从现有应用清单构造中英文任务和同名干扰项，分别测试百、千、万条规模，比较全量发现、摘要搜索、附带详情和精确查询的请求数、传输字节、模型输入长度、前五命中率与 p95 延迟。单独记录索引构建时间和内存。验证描述变化与端点重建。不同主体检索结果应一致，检索期间权限引擎调用次数为零。
2. **同一脚本跨环境、多载体共用与受众隔离迁移**。先覆盖同进程 `gateway.invoke` / `RpcStub` 与沙盒主动回连，再单测双向会话传引用，并验证 MCP 适配器直接复用同一个 `CommandGateway` 完成工具投影与 `callTool` 执行。核对 `rpc.invoke` 链式 pipeline 最终长度、统一 `CommandRejectedError` 失败映射与下游调用次数，并验证零开销 `createCommandClient` 不破坏原生 `RpcPromise` 与 `.map()`。验证远程数组投影只有一次 HTTP 请求，业务命令在并发写入和不同分支授权下保持契约。覆盖上游拒绝时下游未执行、独立查询部分失败时保留成功项。已知路径的远端示例应只发一次业务请求，模型上下文没有正文或全量清单。验证同一命令对两个项目分别成功和拒绝，拒绝原因经 RPC 送达，拒绝后无业务写入；同时完成方法树 → 传输无关 `CommandGateway` + 单 `invoke`、`describeCommands()` → `catalog.manifest()`、移除 `allow`、`CommandDomainError` → `CommandRejectedError`、`deadlineMs` → `AbortSignal.timeout` 与移除 TS7 `sdk-types.ts` 生成器的既有测试迁移。
3. **失败与生命周期**。覆盖上游失败、部分写入、取消、权限撤回、沙盒退出和旧引用复用。按运行记录检索耗时、返回字节、批次数、命令路径和结果标签，避免记录正文与凭据。与[执行后端提案](AGENT_WORKFLOW.md)共同验证隔离和回收。
