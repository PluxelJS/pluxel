# {{packageName}}

{{description}}

## Use the plugin

```sh
vp add {{packageName}} @pluxel/core
```

Register the public named export in your application's plugin list.

```ts
import { defineHostApplication } from '@pluxel/host'
import { {{className}}Plugin } from '{{packageName}}'

export default defineHostApplication(() => ({
	plugins: [{{className}}Plugin],
}))
```

## Develop

Install Node.js 26+ and the global Vite+ CLI. For an npm-based checkout, run the following in the package directory. [Tool setup](https://github.com/PluxelJS/pluxel/blob/main/docs/development/workspace-toolchain.md)

```sh
vp install
vp run setup
vp run check-tests tests/{{pluginName}}.test.ts
```

For Git source development or archive CI, follow the installation procedure for that source. Archive jobs set `PLUXEL_SOURCE_MODE=archive` before installing. [Source workspaces](https://github.com/PluxelJS/pluxel/blob/main/docs/development/source-workspaces.md)

If this package is the Git repository root, run `vp run hooks:install` to check staged files on commit. Inspect the installation with `vp hooks status`. Inside a monorepo, use the repository's hooks.

Export concrete `BasePlugin` classes with `@Plugin()`. The generated control entry uses the same Core peer. For required and optional providers, follow the [dependency example](./docs/pluxel/development/plugin-package.md#声明插件与依赖).

Run `vp run check` to validate authoring rules and package peers. The build checks the same package before cleaning its output directory. Use `vp run fix` to repair, review the diff and run `vp install` if dependencies changed. `vp run verify` also tests and builds this package. [Plugin package checks](./docs/pluxel/development/plugin-package.md#检查与修复)

The template declares the default build and control paths in `package.json`. If you change your output layout, update those declarations before packaging. [Plugin package builds](./docs/pluxel/development/plugin-package.md#插件控制声明)

Portable plugins omit `pluxel.targets`. A package that depends on specific Host entry points declares a non-empty list of supported targets. `pluxel lint --fix` can write an inferred declaration for review. [Plugin targets](./docs/pluxel/development/plugin-package.md#插件目标平台)

After setup, [AGENTS.md](./AGENTS.md) links to the installed development guides. To inspect the running plugin, use `vp exec pluxel agent show-dev-status --root <app-project>` to select its consuming application.
