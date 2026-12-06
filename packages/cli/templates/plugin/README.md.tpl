# {{packageName}}

{{description}}

## Use the plugin

```sh
vp add {{packageName}} @pluxel/core
```

Register the public named export in your application's plugin list.

```ts
import { {{className}}Plugin } from '{{packageName}}'

export const plugins = [{{className}}Plugin]
```

## Develop

Install Node.js 24+ and the global Vite+ CLI. For an npm-based checkout, run the following in the package directory. [Tool setup](https://github.com/PluxelJS/pluxel/blob/main/docs/development/workspace-toolchain.md)

```sh
vp install
vp run setup
vp run check-tests tests/{{pluginName}}.test.ts
```

For Git source development or archive CI, follow the installation procedure for that source. Archive jobs set `PLUXEL_SOURCE_MODE=archive` before installing. To enable commit hooks in a Git checkout, install hk and run `vp run hooks:install`. [Source workspaces](https://github.com/PluxelJS/pluxel/blob/main/docs/development/source-workspaces.md)

Export concrete `BasePlugin` classes with `@Plugin()`. The generated control entry uses the same Core peer. For required and optional providers, follow the [dependency example](./docs/pluxel/development/plugin-package.md#声明插件与依赖).

Run `vp run check` to validate source and package peers. Use `vp run fix` to repair, review the diff and run `vp install` if dependencies changed. `vp run verify` also tests and builds this package. [Plugin package checks](./docs/pluxel/development/plugin-package.md#检查与修复)

After setup, [AGENTS.md](./AGENTS.md) links to the installed development guides. To inspect the running plugin, use `vp exec pluxel agent show-dev-status --root <app-project>` to select its consuming application.
