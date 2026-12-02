# {{packageName}}

{{description}}

Before changing plugin code or package/build configuration, consult the documentation matching the
installed Pluxel version. Run `vp exec pluxel docs` for the canonical upstream documentation entry;
keep this package README focused on its own contract instead of copying framework documentation.

## Install

```sh
vp add {{packageName}} @pluxel/core
```

Import the root named Plugin export into a static catalog or expose the same package root through a
dynamic catalog/source producer. Both routes use the same lowered definition address;
class/display name is not identity.

```ts
import { {{className}}Plugin } from '{{packageName}}'

export const plugins = [{{className}}Plugin]
```

Coding agents: read [AGENTS.md](./AGENTS.md), then use the
[pluxel-development skill](.agents/skills/pluxel-development/SKILL.md), available after workspace setup.
The skill routes development, service diagnostics and live operations to the relevant tools and documentation.

## Develop

Prepare the global Vite+ CLI, Node.js 24+ and hk as described in the
[workspace guide](https://github.com/PluxelJS/pluxel/blob/main/docs/development/workspace-toolchain.md).
This plugin follows the same `vp` commands as Pluxel application starters. Vite+ reads
`packageManager` to select and install the pinned package manager; `mise.toml` offers
optional pinned tool installation.

For Git source development, start in the compiled Pluxel checkout and run
`vp run pluxel source install --root /path/to/project`. In CI, choose a pinned upstream checkout or the
project's committed archives. Archive jobs set `PLUXEL_SOURCE_MODE=archive` before the frozen install.
[Source workspace setup](https://github.com/PluxelJS/pluxel/blob/main/docs/development/source-workspaces.md)

For the default registry setup, run the following commands.

```sh
vp install
vp run setup
# Once the project is a Git repository:
vp run hooks:install
```

Run the relevant test file while editing, for example `vp run check-tests tests/{{pluginName}}.test.ts`.
For complete verification, `vp run verify` checks Oxfmt, Oxlint with the Pluxel rule plugin, unused
lint suppressions, types, tests, and the production plugin build. Core is a peer dependency, and build
and test tooling stays in development dependencies. `pnpm-workspace.yaml` owns their shared compatible
ranges through the catalog and explicitly allows the esbuild install script required by the toolchain.

Run `vp exec pluxel agent find-plugin-sources ./src` to list this package's plugin files, exports and addresses.
In a Node script, import `findPlugins` from `@pluxel/agent-sdk` and call
`await findPlugins(['{{packageName}}'], { root: process.cwd() })`.
Pass a returned entry directly to `inspectPlugin` to locate its schema, or pass its `definition` to
`file.nodesFor` to find saved nodes in a consumer's deployment YAML. [Agent SDK guide](https://github.com/PluxelJS/pluxel/blob/main/docs/development/agent-sdk.md)

To inspect this plugin in a running consumer, use `vp exec pluxel agent show-dev-status --root <app-project>` to find the application’s Vite root. Save the script inside that root and run `vp exec pluxel agent run-script <script-path> --root <app-project>`. The script path is relative to your current directory. Choose a profile with `--profile <name>` when needed and add `--instance <id>` if several instances match. Query or cancel the run using its receipt. The development skill covers HMR batches for edits to a running consumer.
