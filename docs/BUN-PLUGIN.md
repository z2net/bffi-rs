# Building trusted local Rust modules with Bun

Experimental. Integration runs cover Linux x64. Windows and macOS require separate validation.

For registry builds on Bun 1.5, install the Bun development types
(`bun add -d @types/bun@1.5.0`). If your tsconfig restricts ambient types,
include `"bun"` in `compilerOptions.types`. Check that any crate-local
tsconfig resolves its parent and permits TypeScript imports and ESM.
The original single-crate JS path uses the typed source facade when
`@types/bun` is absent. Installing the types selects a separate DTS snapshot.

Install @z2net/bffi where both your application and the generated files
under each crate can resolve it. Pass an absolute project root. Only
registered imports trigger Cargo. All configured manifests are checked
before the first such build. The plugin never discovers projects by
searching for Cargo.toml.

```ts
// build.ts
import { bffiPlugin } from "@z2net/bffi/plugin";

const plugin = bffiPlugin({
  trust: "explicit",
  root: import.meta.dir,
  modules: {
    "bffi:math": { crateDir: "./native/math", package: "math", binary: "core_math", emitter: "emit-json" },
    "bffi:storage": { crateDir: "./native/storage", package: "storage", binary: "storage", emitter: "emit-json" },
  },
});
await Bun.build({
  entrypoints: ["./src/main.ts"], outdir: "./dist", target: "bun", plugins: [plugin],
});
```

```ts
// src/main.ts
import { open as math } from "bffi:math";
import { open as storage } from "bffi:storage";
using numbers = math();
using db = storage();
console.log(numbers.increment(41));
```

Run `bun build.ts` before checking the consumer. For example, in tsconfig.json
use the following paths relative to that file.

```json
{
  "compilerOptions": {
    "paths": {
      "bffi:math": ["./native/math/target/bffi-plugin/alias-math.d.ts"],
      "bffi:storage": ["./native/storage/target/bffi-plugin/alias-storage.d.ts"]
    }
  }
}
```

The alias suffix starts with an ASCII letter or underscore and may contain
letters, digits, underscores and hyphens. Use a list of [alias, definition]
pairs for programmatically assembled registries. This preserves duplicates
for validation. JavaScript overwrites duplicate keys in object literals
before calling the plugin. Aliases differing only in case are rejected.
Names for cdylibs may repeat across crates. The package and library must
identify the local manifest exactly.

The generated open() returns the ordinary disposable API. For crates
exporting bffi_callback_abi!, use `using callbacks = openCallbacks()`
from the same alias and `using bound = callbacks.bind(signature, fn)`.
Pass bound.handle only to the intended native call in the owning isolate.
The callback group has its own loader registration and disposal scope.
Keep the callback alive for the duration of native use. Continue pumping
tasks explicitly and close iterators as in a direct bffi consumer. Build
a Worker as its own entry point and call open() there. No handles are
shared automatically.

## Existing single-crate configuration

```ts
// build.ts
import { bffiPlugin } from "@z2net/bffi/plugin";

await Bun.build({
  entrypoints: ["./main.ts"],
  outdir: "./dist",
  target: "bun",
  plugins: [bffiPlugin({
    trust: "explicit",
    crateDir: import.meta.dir + "/native",
    name: "bffi-plugin-example",
    binary: "arithmetic",
    emitJsonBin: "emit",
  })],
});
```

```ts
// main.ts
import { open, type Api } from "bffi:local";
using api = open();
const typed: Api = api;
console.log(typed.increment(41));
```

Run `bun build.ts` before typechecking. Map the specifier in
`tsconfig.json` under `compilerOptions.paths` with
`"bffi:local": ["./native/target/bffi-plugin/api.d.ts"]`.
Run `bun dist/main.js`. Ship the whole output directory with its relative
layout intact. Use Bun ESM, default file naming and a host release build.
The plugin leaves the existing loader's hash check and disposal rules intact.

## Trust and inputs

Use only local crates you control. Registry crateDir paths resolve from
root. The original form requires an absolute crateDir. Review its Cargo
workspace, configuration, toolchain, dependencies, scripts and emitter.
Cargo can execute arbitrary code, including dependency build scripts.
Protect the project, caches and deployment directory from other writers.
The manifest must declare the configured package and cdylib. Use a binary
like the scaffold's emitter that writes loader JSON to its first argument.
Both registration forms require an emitter with an explicit current
`abiVersion` and decimal `exportsHash`. Rebuild older emitters before upgrading.
A build.rs-only project needs an emitter for this plugin. Use the same
ModuleDef for the runtime ABI and emitter, and release panic unwinding.

No parent search, imported crate paths, config scripts or library overrides
are used. Only an exact import triggers the configured build. The plugin
does not open the library during bundling. Calls to open() load native
code in the consumer process.

Each imported alias has a shared promise per build. Identical concurrent
native requests share one operation. Independent targets can proceed in parallel.
Cargo handles incremental compilation, including dependency and declared
build-script inputs. Each build emits fresh JSON, validates it through the
existing renderer and snapshots the library and generated module under
`target/bffi-plugin/<platform>-<arch>/modules/`. The digest covers plugin
settings, package version, bindings and library bytes. It provides cache
identity only. Bun 1.5 emits declarations for the typed facade. BE builds
reference the annotated source directly. Each snapshot is staged before
a directory rename and the declaration pointer is replaced last. On errors
discard the failed build output. The last successful snapshot can remain
on disk. The plugin never falls back to it. A .building directory guards
the Cargo target against a second process. After a crash, first verify
that there is no active writer before removing that directory. Delete the
plugin target directory between builds to reclaim space.
Cross-compilation, splitting, custom asset naming, custom Cargo target
overrides and hot reload are outside this workflow.

## Diagnostics

Build logs identify the alias, stage and file or option. For example, a
`[resolve]` failure points at a manifest, while `[emit JSON]` identifies
the emitter. Check Cargo stderr for compiler errors. A `[load library]`
error belongs to the consumer. Keep the emitted assets paired with their
bundle and inspect the original loader or handshake error via error.cause.

## Optional Linux executable with a separate library

For a Bun 1.5 Linux host, add `assetBase: "executable"` to the plugin
options in build.ts, run the build script and choose one compiler mode.

```sh
bun build.ts
bun build --compile dist/main.js --outfile dist/app
# Alternative experimental AOT build on Bun 1.5.0
bun compile dist/main.js --outfile dist/app-aot
```

Keep the emitted .so beside dist/app. The intermediate JavaScript in this
mode resolves relative to process.execPath and is intended only as compiler
input. The default mode resolves relative to import.meta.url, which points
inside Bun's virtual filesystem after compilation. Direct compile options
on the plugin build are rejected. The executable still uses dlopen and
requires a compatible host. There is no static linking or extraction.
A separate Linux proof embedded a .so file asset and extracted it to
a private temporary directory before dlopen. This requires a separate
extraction and cleanup design and is outside the plugin contract.
The executable example covers synchronous calls. GPU scenarios are outside this workflow.

## Reproduce

From the repository root with Rust 1.98.0 and Bun 1.5.0 installed, run
`bun install --frozen-lockfile` and
`BFFI_E2E=1 bun test packages/bffi/test/e2e-plugin*.test.ts`.
Repeat with Bun 1.4.2 for the regular bundle. The harness copies
`packages/bffi/test/testdata/plugin-fixture` to a fresh directory, uses
this checkout's Rust facade, checks the generated types on Bun 1.5, relocates the
outputs and executes them in child processes.
