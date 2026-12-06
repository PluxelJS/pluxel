---
title: Pluxel Oxlint 规则
description: 查看已安装的规则与修复能力，将 Pluxel 源码检查接入 Vite+。
---

检查一个插件包用 `vp exec pluxel lint`，加 `--fix` 同时修复源码和可确定的 peer 声明。命令自带源码规则。版本选择和清单写入见[插件包指南](../development/plugin-package.md#检查与修复)。

## 查看当前版本的规则

在安装了 `@pluxel/rolldown` 的项目中运行以下命令，查看每条规则的名称、是否用于构建检查，以及它支持自动修复、编辑器建议还是仅诊断。

```sh
vp exec pluxel lint --rules
```

## 接入项目检查

脚手架用 `vp run check` 同时检查源码与包清单。已有 Vite+ 项目可在 `vite.config.ts` 中配置同一规则集。

```ts twoslash
import { defineConfig } from 'vite-plus'
import {
	createPluxelJsPluginEntry,
	pluxelOxlintIgnorePatterns,
	pluxelRules,
	prefixPluxelRuleSet,
} from '@pluxel/rolldown/oxlint'

export default defineConfig({
	lint: {
		jsPlugins: [createPluxelJsPluginEntry()],
		ignorePatterns: [...pluxelOxlintIgnorePatterns],
		rules: prefixPluxelRuleSet(pluxelRules),
	},
})
```

日志字段和异常记录用法见[插件日志](../plugin-development/logging.md)。
