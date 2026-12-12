---
packages:
  '@pluxel/context': major
  '@pluxel/core': major
  '@pluxel/async': major
  '@pluxel/host': major
  '@pluxel/services': major
  '@pluxel/rolldown': major
  valibot-form: major
---

## Standardized public API naming and `snake_case` error/status codes

Completed a cross-package API consistency pass aligning public entrypoints, error classes, and wire codes across the framework:

- **Unified lowercase `snake_case` codes**: Normalized error, lifecycle-issue, graph-issue, and distribution verification codes across `@pluxel/context` (`context_service_missing`, `context_service_access_denied`), `@pluxel/core` (`VaultError`, `StateError`, `PLUGIN_LIFECYCLE_ISSUE_KIND`, `GraphBuildIssue`, `Effects*Error`, and added `.code` on Core lifecycle/config errors), `@pluxel/host` (`InputBindingError`), `@pluxel/host-vite` (`plugin_source_path_changed`), `@pluxel/workbench` (`WorkbenchRendererError`, `WorkbenchPortableValueError`), `@pluxel/rolldown/distribution` (`verified`, `intact`, `symlink_target`, etc.), and `@pluxel/async` (`limiter_closed`, `singleflight_closed`).
- **`@pluxel/core`**: Renamed `PluginPart.host` → `PluginPart.parent`; removed `./logger` and `./logging/protocol` (consolidated into `./logging` and `./logging/internal`); renamed `FsConfig` → `ZenFsConfig`, `OutboundHttpOptions` → `OutboundHttpConfig`, `LoggingOptions` → `RuntimeLoggingHostOptions`, `SafeParseResult` → `StandardSchemaParseResult`, `AcquireFn` / `ReleaseFn` / `Phase` → `EffectAcquireFn` / `EffectReleaseFn` / `EffectsPhase`.
- **`@pluxel/async`**: Renamed subpath `./grfn` → `./graph` (`grfn` → `graph`, `Ref` → `GraphRef`, `CompileOptions` → `GraphCompileOptions`) and prefixed ambiguous types in `./iter` (`IterSource`, `MapConcurrentOptions`, `MapConcurrentContext`) and `./limit` (`LimitRunOptions`, `LimitTaskContext`).
- **`@pluxel/host`**: Renamed `HostState*` → `HostPolicy*` / `HostGraphPolicy*`, `HostApplicationFactory` → `NodeApplication`, dependency override fields `consumerAddress` / `requirementAddress` / `providerAddress` → `consumer` / `requirement` / `provider`, `defineHostApplication` (on `./application`) → `definePortableApplication`, `createHost` / `startHost` (on `./embedded`) → `createEmbeddedHost` / `startEmbeddedHost`, `env` (on `./environment`) → `hostEnv`, and exported `DeploymentRevisionConflict` & `DeploymentDocumentError` as runtime error classes.
- **`@pluxel/services`**: Renamed `postgres()` → `pg()` (`./pg`), `defineDatabase()` → `defineSqliteDatabase()` (`./sqlite`), `elysiaDevelopment()` → `elysiaViteServer()` (`./elysia/vite`), `NodeModuleArtifactHostOptions` → `NodeModulesOptions`, and `WorkersConfig` → `WorkersOptions`.
- **`@pluxel/rolldown`**: Renamed `PluxelArtifactSetV1` → `DistributionArtifactSetV1`, `clearOxcResolutionCache` → `clearOxcResolveCache`, `OxcToolchainResolveOptions` → `OxcResolveOptions`, and `OxcResolveHit` → `OxcResolveResult`.
- **`valibot-form`**: Renamed `<AutoForm formOpts>` → `formOptions`, `useAutoFormCtx` → `useAutoFormContext`, `webRenderers` → `defaultScalarRenderers`, `readMeta` → `readFormMeta`, `META_TYPES` → `FORM_META_TYPES`, and standardized exported type prefixes (`Form*` / `AutoForm*`).

### Migration

Update imports, symbol references, and `.code` string comparisons to the standardized names and lowercase `snake_case` codes listed above.
