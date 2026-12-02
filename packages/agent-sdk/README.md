# @pluxel/agent-sdk

在普通 Node 24+ 脚本中从包根导入函数。按包名发现插件、定位作者源码和 schema，用同一 `definition` 找到 `pluxel.yaml` 中匹配的节点。文件编辑使用 `patchDeploymentConfig` 生成可审查的文本，`validateDeploymentFile` 检查候选，`writeDeploymentFile` 一次保存。 [多包定位和批量编辑示例](../../docs/development/agent-sdk.md#按包名定位插件和已保存的配置)

```js
import { inspectPlugin, readDeploymentFile } from '@pluxel/agent-sdk'

const source = await inspectPlugin('package:@example/mail::MailPlugin', {
	root: process.cwd(),
	include: ['config'],
})
const file = await readDeploymentFile('./pluxel.yaml')
console.dir(
	{
		plugin: source.data.summary.declaration,
		schema: source.data.sections.config,
		nodes: file.nodesFor(source.data.summary.definition).map((node) => node.reference),
	},
	{ depth: null },
)
```

已有构建或同步的 control 材料可用 `openControl` 查业务签名。显式连接实例时，使用根入口的 `runScript({ target, file })` 提交任务，随后凭原 receipt 查询或取消。 [控制材料](../../docs/development/plugin-control.md) · [从 Node 连接现有 Host](../../docs/development/agent-sdk.md#从-node-连接现有-host)

由 Host 执行的函数从 `@pluxel/agent-sdk/host` 导入 `Script`、`ScriptError` 等可移植契约，通过传入的 `sdk` 操作插件、服务和当前运行代。 [Host 脚本](../../docs/development/scripts.md)
