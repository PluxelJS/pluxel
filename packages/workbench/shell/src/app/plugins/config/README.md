# 配置表单所有权

修改配置表单时，先确定变化属于字段呈现、section baseline 还是提交协议。表单只编辑 portable plan 允许的投影，YAML 编辑器操作该节点完整的保存层输入。两种模式共用 Host 的合成、校验与采用回执。

| 所有者                        | 负责的事实                                                          | 不负责                                                     |
| ----------------------------- | ------------------------------------------------------------------- | ---------------------------------------------------------- |
| 每个 section 的 TanStack Form | values、字段错误、dirty、独立 saved baseline、撤销和 section submit | RPC cache、其他 section baseline                           |
| `ConfigTabContent`            | 字段 renderer，默认值与 React options 对齐                          | runtime client 与 cache                                    |
| `useConfigForms`              | 在 TanStack Store 注册 form instances，派生 action dock flags       | 再保存一份表单值；普通 value 变化不应产生新 flags snapshot |
| `ConfigForm`                  | 选择提交范围，一次捕获参与的 draft，协调保存全部                    | 复制每 section 的 baseline                                 |
| `useConfigSave`               | 表单提交状态、字段错误分派和通知                                    | 把过期结果写回已经改变的表单                               |

`ConfigYamlEditor` 使用按需加载的 CodeMirror 6（`YamlCodeEditor`）并结合 `@pluxel/host/config-yaml` 展示、高亮和解析原生类型，保留开始编辑时的修订及原有顶层键。基于当前 `ConfigPresentationPlan` 提供 Schema 驱动的键名/枚举/布尔/Pluxel 标签自动补全与悬停字段文档卡片（`yamlCompletion.ts`）；输入防抖后依次运行本地 YAML/Pluxel 标签语法检测与服务端 `management.config.validate` Schema 校验，将诊断映射到源码行列并支持点击跳转；另提供格式化、Pluxel 类型标签插入与生效输入只读对比。仅当前草稿收到服务端成功回执后显示校验通过。提交时按路径移除基线中已省略的键，再合并当前映射。外部更新触发回读，冲突保留草稿，撤销后采纳新的基线。

卸载 section 时移除 form store 依赖。同插件的多个文档有独立 instances、baseline 和 DOM anchors，不能按 plugin 名共享表单或草稿。

## 提交与并发

当前 section 使用原生 `form.handleSubmit`，保存全部从 dirty sections 构造一个原子 patch。待保存状态取决于可写值与保存基线的差异。字段改回原值、撤销尚未提交的布尔覆盖或仅调整 record 显示顺序，可以直接关闭文档。分区提交和保存全部通过 `useConfigSave` 发起。完整验证由 runtime 执行，字段校验失败保留输入。

表单、YAML 和重试采用共用 `writePluginConfig`。确认后刷新概览和依赖图，写入开始前已在途的旧读取不能覆盖回执。若写入期间另一次读取仍在进行，或已经观察到不同的修订或采用结果，只回读一次核对当前值。核对前保留已读到的不同结果，核对失败仍返回原写入回执。编辑器只有在回执仍对应当前保存层修订时才能接受该基线。

冲突、写入结果未知或连接失败时回读配置。回读失败保留原写入结果，已有快照的编辑器继续挂载，保留草稿和关闭保护。此时可以继续编辑，保存和恢复继承暂停。重试只读取配置，若保存层修订已变更，用户可选择放弃草稿或基于最新修订重新提交。

分区直接消费 Management 的 V3 `sections`，按当前 Workbench `locale` 解析根 Schema 的 `title`、`description` 和字段文案。切换语言时，文档仅在同一管理会话和插件节点内保留上次成功显示的分区。新语言加载中或读取失败时保留草稿、暂停写入，其他语言的迟到响应只更新对应语言的查询。

控件、patch 和恢复继承使用同一字段写入范围及该分区的保存基线。`ConfigActionDock` 将未保存分区数以可点击浮层暴露，支持直接跳转或按分区单独撤销。响应只有在 form instance 与 draft 仍匹配提交快照时才能 reset 表单。保存全部的 validation errors 要求全部参与快照仍然有效，因为验证可能依赖原本 clean 的 section。同步 admission guard 阻止 React 尚未渲染 pending 时，两个 DOM submit 同时发起写入。

Host 返回的 issue 保留类型化路径。最长 occurrence 前缀确定分区，精确匹配且参与提交的挂载字段接收错误。其余 issue 在文档摘要按绝对路径出现一次。

调用方不能把按钮 disabled 当作唯一并发保护，也不能以新服务端 snapshot 无条件覆盖本地 dirty draft。失败、晚到结果和 owner 切换必须由其提交快照判定。

## 组合、目录与布局

独立 section 需要独立保存基线和撤销，所以保留独立 Form。不能仅为减少实例数量换成共享 parent form 的字段分组；只有真实共享 baseline 的字段块才适合分组。采用新 Form API 前核实它是否保留这些边界，不在本文固定第三方版本号或复制其手册。

`FormToc` 只消费本编辑器生成的 anchors，DOM id 按文档实例隔离。配置目录常驻为滚区上方的粘性横向条，完整层级树与跨分区搜索在浮层中按需展开，不扫描其他文档或 remote renderer，不建立全局目录注册。多 `this.configs.use` 分区按数量与嵌套层级自适应为横向分区标签条或宽容器左侧分区树，同时保持各分区独立的 Form 实例与基线。滚动区域受文档容器约束，字段尽量使用 Mantine 默认尺度；视觉规则见 [Workbench 设计规则](../../../../../../../engineering/WORKBENCH_DESIGN.md)。

## 验证

配置协议或保存改动检查 `shell/tests/plugins/config/plugin-configuration.test.tsx` 及受影响的 query/validation 回归；目录改动检查 `shell/tests/plugins/config/plugin-config-editors.ui.test.tsx`。真实浏览器补查两份同 owner 草稿、取消离开、窄高度滚动和 late MF CSS。只编辑浏览器 draft 没有证明后端保存成功，保存回执也不证明旧 UI draft 未被覆盖。
