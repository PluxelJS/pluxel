# Pluxel example workspace

This is a fixed, neutral example workspace for learning Pluxel plugin development. The project name,
package names and class names are intentionally not generated: rename them only when the example has
become your own application.

Coding agents: read [AGENTS.md](./AGENTS.md), then use the
[pluxel-development skill](.agents/skills/pluxel-development/SKILL.md), available after workspace setup.
The skill routes development, service diagnostics and live operations to the relevant tools and documentation.

Start with the [current upstream Pluxel documentation](https://github.com/PluxelJS/pluxel/blob/main/docs/index.md),
or find source inspection, live operations and tests with `vp exec pluxel docs development/index.md`.
Prepare the global Vite+ CLI, Node.js 24+, hk and Pitchfork as described in the
[workspace guide](https://github.com/PluxelJS/pluxel/blob/main/docs/development/workspace-toolchain.md).

For Git source development, start in the compiled Pluxel checkout and run
`vp run pluxel source install --root /path/to/project`. In CI, choose a pinned upstream checkout or the
project's committed archives. Archive jobs set `PLUXEL_SOURCE_MODE=archive` before the frozen install.
[Source workspace setup](https://github.com/PluxelJS/pluxel/blob/main/docs/development/source-workspaces.md)

For the default registry setup, run the following commands.

```sh
vp install
vp run setup
# In an initialized Git repository:
vp run hooks:install
vp run dev
```

Application starters and standalone plugin templates share the same `vp` command convention.
Use `vp install` for dependencies, `vp run` for project tasks and `vp exec` for project tools.
Vite+ reads `packageManager` to select and install the pinned package manager.

`vp run dev` starts or reuses the Pitchfork service and prints the running Vite application and Workbench URLs on every invocation. The `package.json` setting `pluxel.dev.default` selects `app`, declared as `{ "root": "host/web", "pitchfork": "app" }`. The `local` profile runs the same root in the foreground through `vp run dev:local`. Startup verifies service ownership through the enabled console and does not restart an existing service. Other projects can use a foreground `command` instead of `pitchfork`; Pluxel console operations do not require Pitchfork.

From the generated workspace root, inspect the running application with `vp exec pluxel agent show-dev-status`. To query its plugins, save this script as `host/web/dev/check.ts` and run `vp exec pluxel agent run-script host/web/dev/check.ts`.

```ts
import type { Script } from '@pluxel/agent-sdk/host'

export default ((sdk) => sdk.plugins.list()) satisfies Script
```

Local scripts live inside the selected Vite root. When calling from another directory, pass a script path relative to your current directory and use `--root <project-path>` to find the profile configuration. An explicit `--profile <name>` takes precedence over the default. A sole profile can be selected automatically. Add `--instance <id>` when several instances match. To query or cancel an accepted run, pass its original receipt to `vp exec pluxel agent get-script-result` or `vp exec pluxel agent cancel-script`. [Development console guide](https://github.com/PluxelJS/pluxel/blob/main/docs/development/dev-console.md)

For continuous or multi-file edits while the application is running, use the console guide's HMR batch workflow: `agent control-hmr pause`, edit and check, then `agent control-hmr apply` and verify the result. Failed updates remain paused; use `agent control-hmr resume` only after verification if the original mode was auto. These commands use the same profile and instance selection as `agent run-script`.

Run `vp exec pluxel agent find-plugin-sources ./plugins/todo` to list plugin declarations, files and addresses. In a Node script, `findPlugins` from `@pluxel/agent-sdk` accepts the same package names and directories. Run `vp exec node dev/inspect.mjs` to see how the example passes a discovered entry to `inspectPlugin` to locate its Parts, schema and application bindings. Use the returned node addresses to preview, validate and write deployment YAML changes offline. [Agent SDK guide](https://github.com/PluxelJS/pluxel/blob/main/docs/development/agent-sdk.md) · [Source query guide](https://github.com/PluxelJS/pluxel/blob/main/docs/development/inspection.md)

The host declares its plugins in `host/src/app.ts`. The template sets `config.mode` and `policy.mode` to `saved-first` so user settings take precedence. For an example settings screen, run `vp exec pluxel docs host/fixed-plugins.md`.
Vite development and production execution consume the same `defineHostApplication(factory)` declaration. Keep explicit plugin lists statically resolvable for standalone and modules builds. Use `startup.env` to set `autoStart` and select services. The Node entry point also supplies the deployment root and startup bindings. When targeting another runtime, run `vp exec pluxel docs host/runtime-portability.md` for host requirements and release checks.

Offline `pluxel agent validate-config --application <built-entry>` passes `startup.validateOnly: true`. Keep the application's configuration and policy declarations available and skip startup work such as creating data directories and preparing services.
The application factory returns an explicit service list; `servicesPreset()` from `@pluxel/services/preset` combines base services,
Management and optional Workbench. Set `workbench: false` for a headless application with management capabilities.
Core provides `ctx.vault` directly. `coreConfig.vault` passes `startup.env.PLUXEL_VAULT_DEPLOY_IDENTITY` as the deployment key.
`coreConfig.logtape: {}` selects the default logging configuration, and `coreConfig.zenfs` takes the native storage options.
`host/web/` is an independent private workspace package
for browser-only React source and frontend dependencies; `host/` owns the Vite and Pluxel application
configuration, installs the workspace Plugins and serves the page and Plugin routes on
the application origin shown by the running Vite server (the proxy URL for `app`, or the local URL for `local`). See the [workspace guide](https://github.com/PluxelJS/pluxel/blob/main/docs/development/workspace-toolchain.md) for tool setup, proxy configuration and agent workflows.

The CLI bundles pncat; use `pluxel pncat` without installing a separate `pncat` dependency.
Configuration helpers come from `@pluxel/cli/pncat`. Versions are grouped by
`pncat.config.ts`; use `vp exec pluxel pncat add <package>` to add dependencies, `vp exec pluxel pncat migrate`
to migrate declarations, `vp exec pluxel workspace sync` to align existing catalog versions, and `vp exec pluxel pncat clean`
to remove unused entries. Sync never changes package manifests. Packages still
declare every dependency they directly use: the root centralizes version policy, not dependency ownership.
The governance check rejects bare third-party version specifiers, so every external version remains visible
in one named catalog while internal workspace and peer edges retain their package-owned contracts.
The starter policy already recognizes common React UI, testing, backend/data and build-tool ecosystems;
extend the rules in `pncat.config.ts` when the product adopts a new dependency family.

Vite Task runs each package build through its standard `build` script and native `compile` task, preserving dependency order and build outputs.
The host first builds its web assets, then `vp pack` reads the `pack` block from `host/vite.config.ts`.
That block imports [`host/tsdown.config.ts`](host/tsdown.config.ts), which uses `pluxel({ delivery: 'modules' })` from `@pluxel/rolldown` and copies
`host/web/dist` into `host/dist/public`. The host finally runs
`pluxel distribution create` after that write so the distribution manifest covers browser assets.

Workbench is enabled by default at `/__pluxel/workbench`, alongside the product SPA at `/`.
Both use one origin and one Vite listener. `pitchfork.toml` manages the `app` service,
assigns its internal port and waits for readiness. The project's HTTP proxy configuration
uses one shared public port, `8088`, with URLs such as `http://app.<workspace-directory>.localhost:8088`.
Starting the service also starts the supervisor when needed. No user config, certificates, sudo,
DNS setup or hosts changes are required for browsers that resolve `.localhost`. Existing supervisors
keep their startup settings; see the workspace guide before restarting a shared supervisor.

Use `pitchfork status app`, `pitchfork logs app`, `pitchfork restart app` and
`pitchfork stop app` to inspect and manage the service. Vite owns source hot reload;
Pitchfork owns process lifetime. Set `PLUXEL_WORKBENCH=false` in `pitchfork.local.toml`
under `[daemons.app.env]` and restart `app` to disable Workbench locally.
The application package in `host/package.json` declares the exact Workbench `capnweb` runtime through the backend catalog.
The `app` and `local` profiles are alternative ways to run the same application and share its default data directory. Profiles separate console routing, not data. Run `pitchfork stop app` before `vp run dev:local` when using the same data; for concurrent processes, explicitly set a distinct `PLUXEL_DATA_ROOT` for each.

For foreground debugging with console access, use `vp run dev:local`. The supplied `local` profile runs `vp run @example/host#dev:server` and the CLI binds the foreground process automatically. Use `vp exec pluxel agent show-dev-status --profile local` and `vp exec pluxel agent run-script <script> --profile local` for that instance; Ctrl+C stops it.

`mise.toml` provides pinned tool installation, including the native global Vite+ CLI from GitHub releases. Vite+ selects the package manager, installs dependencies and runs project commands and tasks. `hk.pkl` owns changed-file linting and
formatting (`hk check` / `hk fix`); install its Git hooks explicitly after
`git init`. Full workspace checks remain `vp run verify`, also used in CI.

The application declares `.pluxel/managed-plugins/entries/*.mjs` as a source. `PLUXEL_DATA_ROOT`
selects the data directory relative to the execution root; development uses `host/web`, while both
production launchers use `host`. Set the same absolute path to share data between them, and keep it outside `host/dist`.
Publish precompiled ESM there to make Plugins available in the catalog; availability does not start them.
The declaration validates and freezes data. Native startup accepts one snapshot; Vite owns live observation.

`vp run build` emits modules delivery: `host/dist/app.mjs` exports the factory and product, package dependencies
remain installed, and each example Plugin builds its public `dist/index.mjs` before the host. Local
Plugin/Node/Workbench artifacts are compiled. `vp run @example/host#start`
runs `host/start.mjs` in native Node. The application `launch` callback opens the listener after startup is accepted
and explicitly selects the compiled SPA directory; Workbench serves its own Shell. Publish sources before
starting a fresh process to accept their new versions. The launcher binds before evaluating business imports;
do not preload the application or its dependency graph. The host declares every package in the official
shared list directly so binding does not depend on workspace hoisting.

For continuous production updates, run `vp run @example/host#start:vite` after building. The independent
`host/vite.runtime.config.ts` loads the same compiled factory; `host/start-vite.mjs` owns the production session
and closes it on shutdown. It serves compiled assets and business HTTP/WebSocket without a development
console or browser Vite middleware. For a deployment that omits development dependencies, first declare
its execution tools as runtime dependencies with `cd host && vp exec pluxel pncat add @pluxel/host-vite vite`.
Native deployment keeps these tools in development dependencies. Development continues to use `host/vite.config.ts` and the source factory.

## What the example demonstrates

- `packages/domain` provides framework-neutral Todo value rules with ordinary Vitest tests.
- `plugins/todo` owns Todo state and one exported Valibot config schema. The host reuses that
  schema to validate the `EXAMPLE_TODO_MAX_ITEMS` first-start seed read by the application factory.
  Todo rows and their next ID use the Plugin's native TinyBase Store. The seed title applies only
  when no saved snapshot exists; an empty saved collection stays empty. Methods update memory
  synchronously, and the Host saves changes and drains pending writes on close.
  Add application-specific environment variables to your deployment configuration explicitly.
- `plugins/http` declares `TodoPlugin` as a required constructor dependency and validates HTTP input.
- `plugins/todo` observes `AuditPlugin` through `definePluginRef()` as an optional integration.
- Plugin tests use the Pluxel Vitest preset and the smallest matching core/runtime test host.
- `host/web` is the `@example/web` workspace package and declares its frontend-only dependencies.
- `host/vite.config.ts` serves that source and lets generation-scoped Elysia routes claim `/api` before SPA fallback.
- `host` records `@example/web` as a build input, installs the workspace Plugins and owns one application declaration for development and production.

Open the application URL printed by `vp run dev`. The Todo UI calls the same-origin Plugin-owned
`/api/example/todos` routes to list, create, complete and remove items.

## Run a focused test

Run the Todo plugin's test task with a file filter from the workspace root.

```sh
vp run @example/todo-plugin#check-tests tests/plugin.test.ts
```

For complete workspace verification, `vp run verify` runs governance checks, formatting,
Pluxel Oxlint rules, type checking, tests and the production
application build. To create a real publishable plugin package alongside the examples, use:

```sh
vp exec pluxel new --name @your-scope/your-plugin plugins
```
