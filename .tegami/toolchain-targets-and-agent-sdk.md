---
packages:
  '@pluxel/rolldown': major
  '@pluxel/host-vite': major
  '@pluxel/cli': major
  '@pluxel/agent-sdk': major
  '@pluxel/test': major
  '@pluxel/create': minor
  '@pluxel/core': minor
---

## Consolidated plugin toolchain, host targets, Git source workspaces, and unified Agent SDK

### Toolchain & build presets (`@pluxel/rolldown`, `@pluxel/host-vite`, `@pluxel/test`, `@pluxel/create`)

- **Consolidated entries**: Renamed `pluxel()` → `pluxelApplication()` on `@pluxel/rolldown`, added `pluginPackage()` and `definePluxelPluginPack()`, unified Vite integration onto `@pluxel/rolldown/vite` (`pluxelVite()`) and removed fragmented subpaths (`./build`, `./oxlint`, `./plugins`, `./vite/*`, and `@pluxel/host-vite/modules`). Added `@pluxel/rolldown/workspace/starter` (`definePluxelStandalonePluginConfig`, `definePluxelOxlintConfig`, `definePluxelPluginTasks`, `pluxelTaskCache`, `workspaceTestTasks`, `checkStarterWorkspace`).
- **Faster declarations & shared caches**: Framework packages adopt Oxc `isolatedDeclarations` DTS emission; plugin builds share content-addressed `.pluxel/plugin-artifacts/{control,dts,i18n}/` caches (`PLUXEL_DISABLE_ARTIFACT_CACHE=1` to bypass); decorator metadata settings are inherited automatically from `tsconfig.json`; plugin control materials now generate against `@pluxel/core/internal/control-reference` without requiring `@pluxel/host`.
- **Unified `pluxel lint` & `pluxel.targets`**: Added `pluxel lint` (`--root`, `--workspace`, `--scope`, `--rules`, `--fix`) powered by a shared AST checker and Oxlint auto-fixer, plus `@pluxel/core/plugin-targets` (`node`, `embedded`, `cloudflare`) static source and chunk portability auditing.
- **Git source workspaces & CI archives**: Added `pluxel source commit`, `pluxel source install --checkout`, and `PLUXEL_SOURCE_MODE=git|archive` for reproducible offline CI archives under `.ci/pluxel/`.
- **`@pluxel/host-vite` & `@pluxel/test`**: Renamed `host()` → `hostVite()`, `hostSingletons()` → `hostViteSingletons()`, `TestHost.dispose()` → `TestHost.close()`, and `createFixture()` → `createMemoryFixture()`; unified `definePluxelVitestConfig()` onto `pluxelVite()` with adaptive `resolvePluxelVitestMaxWorkers()`.

### Unified `@pluxel/agent-sdk` & `pluxel agent`

- Consolidated `@pluxel/agent-sdk/{source,control,client}` into the root `@pluxel/agent-sdk` entrypoint alongside offline deployment YAML editing and validation (`readDeploymentFile`, `patchDeploymentConfig`, `writeDeploymentFile`, `validateDeploymentFile`, `readDeploymentConfigSchema`), renaming `syncPluginControl` → `syncControl`, `HostTarget` → `HostConnectionTarget`, and `ReceiptQueryOptions` → `ScriptReceiptOptions`.
- Replaced top-level `pluxel script` and `pluxel dev <control-subcommand>` with unified `pluxel agent` commands (`find-plugin-sources`, `validate-config`, `show-effective-config`, `show-config-schema`, `show-dev-status`, `control-hmr`, `sync-control`, `run-script`, `get-script-result`, `cancel-script`).

### Migration

1. Update `pluxel()` → `pluxelApplication()`, `host()` → `hostVite()`, `hostSingletons()` → `hostViteSingletons()`, and `@pluxel/host-vite/modules` `pluginModules()` → `@pluxel/rolldown/vite` `pluxelVite()`.
2. Adopt `definePluxelPluginPack()` in plugin `tsdown.config.ts` and `definePluxelStandalonePluginConfig()` in standalone plugin `vite.config.ts`.
3. Update `@pluxel/agent-sdk/{source,control,client}` imports to `@pluxel/agent-sdk`, replace `pluxel script` / `pluxel dev status|run|hmr` calls with `pluxel agent <subcommand>`, and rename `TestHost.dispose()` → `close()` and `createFixture()` → `createMemoryFixture()`.
