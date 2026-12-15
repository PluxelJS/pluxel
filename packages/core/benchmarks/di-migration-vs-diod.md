# DI Migration Benchmark Summary

This document records the `@pluxel/core` DI migration against the pre-migration `diod` implementation with benchmark facts only.

## Scope

Two benchmark layers were used:

1. Pure DI kernel archived result:
   `packages/core/benchmarks/di-kernel-vs-diod.md`
   This records the internal kernel and `diod` comparison used to validate the migration.

2. Real plugin lifecycle:
   `packages/core/bench/pluginLifecycle.bench.ts`
   This compares current `@pluxel/core` against the pre-migration `diod` baseline from commit `7c800b89`.

## Archived Environment

- Date: `2026-04-14`
- Runtime: `bun 1.3.4`
- Current workspace: GitButler workspace HEAD `a41338dc`
- Pre-migration baseline: `7c800b89` (`origin/main` at benchmark time)

This Bun result is retained as a migration record only. Current benchmark scripts execute directly
on the workspace Node runtime and same-runner regression checks compare base and head on that Node
process; the archived Bun result is not a current regression reference.

## Commands

The current kernel benchmark measures retained plugin instances. It separates replacing the
implementation in one slot from changing the owner of a token. The archived eight-case table
below describes the original migration workload. Current results go to the package's
`.bench-results/di/` directory by default.

```sh
# current lifecycle benchmark on Node
vp run @pluxel/core#bench:dist

# current internal DI kernel vs retained benchmark-local diod
PLUXEL_DI_BENCH_TIME_MS=1000 PLUXEL_DI_WARMUP_MS=300 PLUXEL_DI_BENCH_ROUNDS=3 \
PLUXEL_DI_BENCH_OUTPUT_DIR=.bench-results/core/di \
  vp run @pluxel/core#bench:di

# same-runner base/head regression comparison on Node
vp run bench:core:compare
```

## Raw Reports

- Pure DI report: `packages/core/benchmarks/di-kernel-vs-diod.md`
- Generated lifecycle reports: `packages/core/benchmarks/plugin-lifecycle.{json,md}` (ignored)
- Archived Bun pre-migration lifecycle baseline:
  `packages/core/benchmarks/plugin-lifecycle.diod-baseline.json`

## Result

### 1. Archived DI kernel

The internal DI kernel won all 8 direct DI scenarios against `diod`.

| Scenario                                        | Speedup |
| ----------------------------------------------- | ------: |
| Cold full build chain x64                       |   2.21x |
| Cold build + first resolve chain x64            |   1.97x |
| Hot no-op build chain x64                       |   4.75x |
| Hot add/remove leaf star x128                   |   1.08x |
| Hot base retarget star x128                     |   1.63x |
| Hot replace root with old-token alias star x128 |   1.78x |
| Hot resolve base singleton star x128            |   1.22x |
| Hot resolve transient chain x32                 |   9.95x |

Geometric mean speedup: `2.30x`.

Conclusion at this layer: the lightweight DI kernel is materially faster than `diod`.

### 2. Archived Plugin lifecycle

Current `@pluxel/core` was compared against the pre-migration `diod` baseline on the same lifecycle benchmark suite.

Improved scenarios:

| Task                                                  | Ops delta | Latency delta |
| ----------------------------------------------------- | --------: | ------------: |
| cold: build star baseline                             |   +57.61% |       -35.69% |
| cold: build chain baseline                            |   +43.30% |       -32.84% |
| cold: build big baseline (independent + star)         |   +24.41% |       -21.28% |
| incremental: add/remove leaf (star)                   |   +47.89% |       -30.87% |
| restart: leaf (star)                                  |   +16.98% |       -11.50% |
| restart: root (star)                                  |   +17.06% |       -15.92% |
| hmr: replace leaf (star)                              |   +54.16% |       -39.48% |
| hmr: replace root (star)                              |   +31.50% |       -25.77% |
| unregister: leaf cascade (star)                       |   +64.27% |       -38.92% |
| unregister: root cascade (star)                       |   +37.53% |       -27.98% |
| restart: chain middle (deep)                          |   +20.10% |       -15.98% |
| restart: chain leaf (deep)                            |   +22.90% |       -17.89% |
| unregister: chain middle cascade (deep)               |   +20.98% |       -14.80% |
| config: inject-heavy restart                          |   +60.55% |       -42.48% |
| big: noop commit (independent + star)                 |   +12.00% |       -25.00% |
| big: incremental add/remove leaf (independent + star) |  +188.82% |       -64.69% |
| big: hmr replace leaf (independent + star)            |   +63.79% |       -37.84% |
| big: hmr replace root (independent + star)            |   +39.49% |       -29.77% |

Only remaining measured regression:

| Task                         | Ops delta | Latency delta |
| ---------------------------- | --------: | ------------: |
| baseline: noop commit (star) |   -12.52% |         0.00% |

That regression is not operationally meaningful:

- mean latency stayed at `0.002ms`
- it only affects the empty-commit overhead floor
- all real work paths improved

## Interpretation

These archived measurements compare the specified migration commits and runner only. They show improvements in the listed lifecycle workloads, with unchanged rounded mean latency for the empty-commit case. They do not establish performance of later revisions or identify a bottleneck without profiling.
