# @pluxel/agent-sdk

在终端用 `vp exec pluxel agent list-packages` 列出工作区包与导出子路径，用 `vp exec pluxel agent resolve-import @example/shared/cards#resolveCard` 跨包跳到任意模块与导出符号源码，用 `vp exec pluxel agent find-plugin-sources @example/mail` 逐行查看插件文件、行列、类型和地址。追加 `--json` 可取得完整条目。在普通 Node 26+ 脚本中，从包根导入 `listWorkspacePackages`、`resolveImports` 或 `findPluginSources`，传入相同参数即可直接使用条目。 [源码查询](../../docs/development/inspection.md) · [从包名或目录找到插件](../../docs/development/agent-sdk.md#从包名或目录找到插件)

```js
import { findPluginSources, inspectPlugin, readDeploymentFile } from '@pluxel/agent-sdk'

const file = await readDeploymentFile('./pluxel.yaml')
for (const plugin of await findPluginSources(['@example/mail'])) {
	const source = await inspectPlugin(plugin, { include: ['config'] })
	console.dir(
		{
			plugin: plugin.declaration,
			schema: source.data.sections.config,
			nodes: file.nodesFor(plugin.definition).map((node) => node.address),
		},
		{ depth: null },
	)
}
```

修改默认节点用具体插件的 `plugin.nodeAddress`。从 YAML 字段反查时，用 `file.nodes.filter(node => node.locate(['字段名']))` 取得匹配的节点，把 `node.address` 交给 patch。用 `patchDeploymentConfig` 预览差异，`validateDeploymentFile` 校验草案，`writeDeploymentFile` 一次保存。 [多包定位和批量编辑示例](../../docs/development/agent-sdk.md#按包名定位插件和已保存的配置)

本地构建的 control 材料可用 `openControl(directory)` 查业务签名。从 Host 同步后，用 `using catalog = await openControl(result.snapshotRoot)` 打开本次同步的版本。显式连接实例时，使用根入口的 `runScript({ target, file })` 提交任务，随后凭原 receipt 查询或取消。 [控制材料](../../docs/development/plugin-control.md) · [从 Node 连接现有 Host](../../docs/development/agent-sdk.md#从-node-连接现有-host)

由 Host 执行的函数从 `@pluxel/agent-sdk/host` 导入 `Script`、`ScriptError` 等可移植契约，通过传入的 `sdk` 操作插件、服务和当前运行代。 [Host 脚本](../../docs/development/scripts.md)
