# Eventure source in Pluxel

This copy is based on [PluxelJS/Eventure](https://github.com/PluxelJS/Eventure)
commit `0fe9cc822ef6a1d80f86e40af8388e773a498ffb` (package version `0.6.0`).
The workspace keeps both emitters’ listener storage private. Subclasses inspect
registrations through `count()` and the copy returned by `listeners()`. Synchronous
dispatch specializes the single-payload call. A channel with one listener calls it directly.
Larger snapshots handle errors around the traversal.
The original import was `f2aa42919b105372566e39673b5eefcb316b5876`, tag `v0.5.0`. See
[CHANGELOG.md](./CHANGELOG.md) for the migration and [LICENSE](./LICENSE) for the license.

This workspace copy is the Eventure implementation used by Pluxel Core. Core
links it during development and bundles its JavaScript and declarations for
publication, so Pluxel consumers do not install `eventure` for Core. Eventure
remains a separate upstream package with its own release history; Pluxel's
Tegami release does not publish this vendor workspace.

When changing Eventure here, run its typecheck and tests, then build Core and
check the packed Core entry and declarations. Update this snapshot reference
when importing another upstream revision.

Vite+ owns the build, test, lint, format and benchmark tasks in `vite.config.ts`.
From this directory use `vp run dev` to rebuild on change, `vp run build` for
a release build, `vp run test` for the test suite, and `vp run check` for the
package’s formatting, linting and types. Pluxel’s root lint and formatting
rules exclude vendor sources. Both benchmark tasks use Node and the workspace
lockfile (see [PERFORMANCE.md](./PERFORMANCE.md)).
