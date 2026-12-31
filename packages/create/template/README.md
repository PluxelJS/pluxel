# Pluxel Todo workspace

The React client calls `/api/example/todos`. `HttpPlugin` requires `TodoPlugin`, which persists Todos with `ctx.state` and records changes when `AuditPlugin` is running. The example uses fixed package and class names.

## Start the application

Install Node.js 26+, the global Vite+ CLI and Pitchfork (or use `vp run dev:local` to run in the foreground without Pitchfork). For an npm-based checkout, run these commands from the workspace root. [Tool setup](https://github.com/PluxelJS/pluxel/blob/main/docs/development/workspace-toolchain.md)

```sh
vp install
vp run setup
vp run check
vp run dev
```

`vp run dev` starts the background `app` daemon via Pitchfork. Run `vp run dev:status` or `vp run dev:logs` to inspect the Application and Workbench URLs, or run `vp run dev:local` in the foreground.

If this workspace is the Git repository root, run `vp run hooks:install` to check staged files on commit. Inspect the installation with `vp hooks status`. CI runs `workspace:verify` independently of local hooks.

For a Git source checkout or an archive-based CI job, follow the installation procedure for your source. Archive jobs set `PLUXEL_SOURCE_MODE=archive` before installing. [Source workspaces](https://github.com/PluxelJS/pluxel/blob/main/docs/development/source-workspaces.md)

After setup, `docs/pluxel/` contains the guides for the selected framework version. Project instructions are in [AGENTS.md](./AGENTS.md). [Upstream documentation](https://github.com/PluxelJS/pluxel/blob/main/docs/index.md)

## Work on the example

Edit [the client](./host/web/src/client/main.tsx) for UI changes, [HttpPlugin](./plugins/http/src/index.ts) for request handling and [TodoPlugin](./plugins/todo/src/index.ts) for storage, configuration and optional auditing. [The application factory](./host/src/app.ts) declares services, startup policy and the initial Todo configuration.

Run `vp exec node dev/inspect.mjs` to inspect the Todo declaration and application bindings. For a running app, use `vp exec pluxel agent show-dev-status` (or `vp run dev:status`) to inspect its console. `vp run dev:local` runs the same Vite host directly in the foreground without Pitchfork. Stop `app` with `vp run dev:stop` (or `pitchfork stop app`) before switching, or set distinct `PLUXEL_DATA_ROOT` paths for concurrent runs. [Console and HMR](./docs/pluxel/development/dev-console.md)

Add dependencies in the package that uses them. For example, to add schema validation to the HTTP plugin, run the following from the workspace root. [Catalog maintenance](./docs/pluxel/development/starter-monorepo.md#添加与管理依赖)

```sh
cd plugins/http
vp exec pluxel pncat add valibot
cd ../..
vp install
```

## Check and test

`vp run test` runs every workspace member with a `test` script. For a new plugin, use the Todo plugin's package scripts and `vite.config.ts` (`pluginPackage()` + `pluxelMemberTasks()`). `vp run check` checks source and manifests without repairing them. When plugin dependencies or config change, use `vp run fix` to sync `declare static readonly $spec`, peer declarations and the required or optional roles in `pluxel.pluginPackages`. Review the diff and run `vp install` if dependencies changed.

To check and test Todo on its own, run both commands. [Source rules and settings](./docs/pluxel/reference/oxlint.md) · [Plugin package checks](./docs/pluxel/development/plugin-package.md#检查与修复)

```sh
vp exec pluxel lint --root ./plugins/todo
vp run @example/todo-plugin#check-tests tests/plugin.test.ts
```

## Build and run in production

```sh
vp run verify
vp run @example/host#start
```

`vp run verify` includes the production build. For a build alone, run `vp run build`. The Node launcher loads `host/dist/app.mjs` and serves the SPA from `host/dist/public`. Deploy the installed runtime dependencies with the modules build. To observe updates continuously, use `vp run @example/host#start:vite`. A deployment that omits dev dependencies must install `@pluxel/host-vite` and `vite` as runtime dependencies for that launcher. [Distribution](./docs/pluxel/development/distribution.md)

`PLUXEL_DATA_ROOT` selects the data directory, relative to `host/web` in development and `host` in production by default. Use an absolute path outside `host/dist` to reuse persistent data. The factory discovers precompiled plugins under `managed-plugins/entries/` inside that data directory.
