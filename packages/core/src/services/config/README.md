# ConfigService（Core）设计说明

## 目标

`ConfigService` 是唯一的内存配置引擎：按 canonical `PluginNodeAddress` index key 保存 raw record 与 revision，在 Plugin `init()` 前
校验完整 object schema、回填默认值并缓存 normalized snapshot。

Plugin 只用一个普通 class field 声明配置：

```ts
static readonly [PLUXEL_SPEC] = { config: PluginConfig } as const
private readonly config = this.$use.config(PluginConfig)
```

工具链将 field name、Standard Schema 对象和可选 source 注册到 Plugin definition facts。Core 负责注入时机和校验；runtime
子类只增加 persistence load/save、readonly policy 与 write coalescing，不复制 record、revision 或 validation 状态。

## Schema contract

`ConfigService.ensureValidated(address, authority, options)` 接受携带 Standard Schema v1 的 immutable config-definition authority。
每个具体 Plugin 最多一个 object schema；嵌套对象表达 section 和层级，不存在额外 schema-key namespace、binding map 或 layout template。

纯函数 helper：

- `collectConfigDefaults(schema, { missingObjectDefault })`：取得完整 object defaults；
- `validateConfigRecord(schema, record)`：校验并返回 normalized object。

schema 的输入和输出以普通对象为根，支持有限无环值树及原生 Date、Map、Set、Uint8Array、Blob、File、bigint、undefined 和特殊数值。校验结果独立于保存输入。普通数据深冻结，携带原生对象的记录按值提供隔离副本。Map/Set 保留顺序，Blob/File 比较字节及标准元数据。

## 关键语义

- owner 是 `ctx.pluginInfo.nodeAddress` 或 control plane 提交的 canonical `PluginNodeAddress`；ConfigService 不 intern Core slot，
  因此 unmaterialized definition/fork 的 durable config 不会创建 Core tombstone。
- `getValidatedConfig(address, authority)` 不回退 raw；revision 或 candidate authority 不匹配、或未先完成 validation 时抛错。
- `getRawConfig(address)` 读取当前内存 record；Host 的原始保存层通过 `getManagedInput(address)` 单独持有。
- `ensureValidated(address, authority)` 只在 raw revision 与 immutable candidate authority 都未变化时复用 cache。
- control plane 第一次校验成功后先 stage normalized desired record 与 validated snapshot，persistence flush 成功后才 confirm 为新的
  revision；随后 Core generation 注入复用该次校验结果，不再次执行可能非确定的 schema transform。confirm 同时检查校验前 revision，拒绝覆盖
  并发的新 record；flush 失败的 staged revision 对 Core 不可见。
- `patchConfig(address, patch)` 与 `unsetConfigKeys(address, keys)` 修改同一个 owner record；`batch()` 只用于 runtime 合并持久化写入，
  不承诺事务回滚。
- config sentinel 在实例构造后、`init()` 前替换；constructor 和其他 field initializer 不得读取它。

## Runtime adapter

Host adapter 从声明、saved storage 和显式部署 bindings 合成 effective input，用它及定义身份验证缓存。Host 的 `getRawConfig()` 始终返回合成输入，`getValidatedConfig()` 读取已发布的输出。管理查询分别暴露 `managedInput`、`effectiveInput` 和 `config`。管理及插件自写操作把原始保存层写入 pluxel.yaml 的节点 config 块。`fromEnv()` 的缺失值不产生覆盖，存在的 env 路径只读。完整来源及 merge 契约见 [`engineering/CONFIG.md`](../../../../../engineering/CONFIG.md)。

## 测试策略

优先用经过 semantic lowering 的 Core/Runtime test host 走真实 Plugin 启动流程。首次 lifecycle 前的 fixture config 通过
`host.add(PluginCtor, { initialConfig })`（Runtime 对应 `host.start(...)`）建立；Runtime 已提交的 config 必须通过
`host.config.patch()` 走 production persistence 与 generation notification。Core 内部若要直接观察 raw revision、cache 或 rollback，使用
`@pluxel/core/internal/test`，不把 root ConfigService authority 暴露给 Plugin 作者。另行覆盖 invalid schema、defaults、cache revision、
structured owner isolation 与 runtime persistence；所有路径都消费同一个 lowered object-schema fact。
