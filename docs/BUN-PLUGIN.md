# Building trusted local Rust modules with Bun

## ABI selection

Registry imports and `bffi:local` default to full-1. Set `abi: 1` in
shared options for legacy-only builds or on an individual registration
as for storage below. Allowlist trusted manifests with `trust: "explicit"`.
The cache separates ABI, profile, digest, emitter, tool versions, target,
flags and asset mode. Preserve declared sidecar hashes. On full-1 use
`open()`, bind via `api.callbacks.bind`, revoke and [drain](SESSION-LIFECYCLE.md)
before Worker exit. The embedded offline path targets Linux x64 Bun 1.5
only. Historical runs below do not certify the 0.3.0 candidate.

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

const options = {
  trust: "explicit",
  root: import.meta.dir,
  modules: {
    "bffi:math": { crateDir: "./native/math", package: "math", binary: "core_math", emitter: "emit-json" },
    "bffi:storage": { abi: 1, crateDir: "./native/storage", package: "storage", binary: "storage", emitter: "emit-json" },
  },
} as const;

// The second argument is optional. It receives only imported aliases.
const plugin = bffiPlugin(options, async ({ compilerOptions, modules }) => {
  console.table(modules.map(({ alias, declaration }) => ({ alias, declaration })));
  // This example owns tsconfig.bffi.json. Give concurrent builds distinct destinations.
  await Bun.write("./tsconfig.bffi.json", JSON.stringify({
    extends: "./tsconfig.json",
    compilerOptions,
  }, null, 2));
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

Run `bun build.ts` and, after success, `bun check --no-script -p tsconfig.bffi.json`
on Bun 1.5. The example assumes the build script runs from the project root.
Merge any other `compilerOptions.paths` you need into the generated map.
Keep it local, as the values are absolute paths to this generation.
Use runtime imports for the aliases you want to build. A type-only import
may be erased before resolution.

The optional callback runs in Bun's successful onEnd hook. Bun awaits it.
It gets the same immutable files the bundler just used, without running
Cargo, the emitter or Bun DTS again. Only use its output after Bun.build
itself succeeds. A failed build may leave a previous local tsconfig.
Each entry in `modules` has the following fields.

| Field | Meaning |
| --- | --- |
| alias, id | Registered import and content identity for this generation |
| declaration | Exact surface.d.ts or annotated index.ts on the source fallback |
| pointer | Stable .d.ts re-export for editors following the last published module |
| manifest | Snapshot-local snapshot.json with file names and SHA256 digests |
| asset | Native file in the cache used by the bundler. Ship the emitted dist copy for sidecars |

The TypeScript surface follows bffi metadata. For example, u32 maps to number,
i64 and u64 to bigint, Option&lt;i64&gt; to bigint or null, and records to
objects with the declared fields. Async exports return promises and stream
exports are async iterators. The shared renderer determines the exact types.

Alternatively, for editors using stable paths, configure tsconfig.json
relative to that file.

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

The generated open() returns the ordinary disposable API. For legacy crates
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
on disk. The plugin never falls back to it.

## Writers, readers and maintenance

Offline retirement verifies the active successor's declaration pointer,
inventory and file hashes before removing an older snapshot. A malformed
or incomplete successor blocks retirement. Keep explicit offline
maintenance for snapshots that may still have readers.

Use a trusted local filesystem on a single host and PID namespace. Keep
the reserved target, .bffi and plugin cache directories free of symlinks,
external writers and other plugin versions. Use separate dist directories
for simultaneous Bun builds. Only the plugin cache is coordinated.

- One process can share a native compilation across concurrent imports.
  Writers for a target serialize through publication. Other processes
  poll for the same host's `.building` directory every 50 ms for up to
  60 seconds. Timeout fails the waiting build. It never expires a live
  owner. Unknown guards fail closed. A long Cargo build may need a retry.
- The writer records a unique token, PID, hostname and target. It removes
  its own marker and the empty guard in finally. Scratch files are private
  to one operation. A failed operation cannot publish a partial directory.
- Each consuming build pins its snapshot with a `.using-<id>-<token>`
  marker before releasing the writer. A different snapshot cannot replace
  that alias's pointer while pinned. Retry after the competing build finishes.
  Reader pins last through the plugin's onEnd callback, including asynchronous
  work awaited there. They do not track editors or later external reads.
  Publication is per module. Other complete modules may remain if a build fails.
- Consumers load independent sidecars or explicitly installed generations.
  Do not load cache paths directly. Build cache maintenance never removes
  a deployed library or invokes dlclose.
  Keep a snapshot for as long as a saved tsconfig, editor or other external
  tool needs it. No timer or automatic eviction runs.

For explicit maintenance, stop all readers, builds, emitters and orphaned
Cargo processes first. Import `maintainBffiCache` from the same plugin
subpath. Pass the original options and alias. Each call handles one exact
item. The following examples are independent.

```ts
// Remove a previous id from a saved build report after retiring its consumers.
await maintainBffiCache(options, "bffi:math", { offline: true, remove: oldId });

// Recover a dead writer using the UUID filename inside .building.
await maintainBffiCache(options, "bffi:math", { offline: true, recover: writerToken });

// Recover a dead reader using both fields from .using-<id>-<token>.
await maintainBffiCache(options, "bffi:math", { offline: true, recover: readerToken, reader: id });
```

Removal requires a successor, no pin, the matching configuration and an
exact inventory of regular files with matching contents. The plugin derives
the file list from configuration and checks it against the stored manifest.
It moves the old directory out of the snapshot namespace before unlinking
individual files. A partial cleanup can leave a private .retired- directory.
Recovery checks the local owner record and requires a missing PID. A live
or reused PID, uncertain status, changed token or foreign record blocks it.
Unmarked legacy snapshots, empty crash guards and abandoned scratch folders
require separate offline review. Never clear a directory solely by age.

## Build sessions and targets

| Request | Contract |
| --- | --- |
| Fresh Bun.build with target bun, ESM and relative assets | Supported. Reusing the plugin object across fresh calls is supported |
| Watch, hot reload, incremental or rebuild flags passed to the builder | Rejected at setup. A second start of the same builder is rejected too |
| Splitting, custom naming.asset, publicPath or direct compile | Rejected. Keep Bun's default asset naming. Compile the result separately |
| Cross compilation | Host only. No target override option. CARGO_BUILD_TARGET is rejected on alias resolution |

An external watcher can serialize fresh builds into separate output
directories. Include Cargo sources and dependencies in its inputs. Publish
each completed output with the paths from its own successful report. Keep
old paths while readers need them. The plugin cannot monitor Cargo edits
via Bun's CLI watcher or detect every external restart, Cargo config or
second-stage target override. Use a native toolchain and the same host
throughout. Shared network caches are unsupported.

## Diagnostics

Before Cargo, the plugin checks PATH, resolution of @z2net/bffi from the
crate and, when Bun DTS is selected, @types/bun. Run `cargo --version` in
the build environment. A release alias that cannot be matched to Cargo's
deps output is left alone. Inspect the target before retrying.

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
bun build --compile --aot dist/main.js --outfile dist/app-aot
```

Keep the emitted .so beside dist/app. The intermediate JavaScript in this
mode resolves relative to process.execPath and is intended only as compiler
input. The default mode resolves relative to import.meta.url, which points
inside Bun's virtual filesystem after compilation. Direct compile options
on the plugin build are rejected. The executable still uses dlopen and
requires a compatible host. There is no static linking or extraction.

## Opt-in embedded AOT for a trusted local project

Select `assetBase: "embedded"` in the same explicit plugin configuration.
Use Linux x64, Bun 1.5.x with Bun types and the same runtime version for
both stages. Only 1.5.0 was tested. Keep the resolved crate and regular
Cargo.toml under the project root. The plugin accepts a regular host
library of 1 byte to 16 MiB per imported alias. The project, dependencies,
build tools, executable and installation tree must all be trusted.
Bun includes base64 data in the intermediate JS. Budget for larger
bundles, decoding and synchronous verification at every open.

For a registered alias bffi:mixed, use this entry in the first build.
The app owns the maintenance interface. Restrict it to the operator.

```ts
import { embeddedId, installEmbedded, retireEmbedded } from "bffi:mixed";
const action = Bun.isMainThread ? Bun.argv[2] : undefined;
if (action === "install") {
  console.log(installEmbedded({ offline: true }));
} else if (action === "retire") {
  retireEmbedded({ offline: true, token: (await Bun.stdin.text()).trim() });
} else if (action === "id") {
  console.log(embeddedId);
} else {
  await import("./main.ts");
}
```

Compile that output and deliver only the trusted executable. Example for
one alias, from a trusted private parent, with operator-only receipt storage.

```sh
umask 077
mkdir -m 700 release
bun build --compile --aot dist/embedded.js --outfile release/app
release/app install > receipt
release/app
# After all consumers exit and new launches are blocked
release/app retire < receipt
```

Each alias exports its own full snapshot ID and maintenance functions.
Install once per ID before starting readers. Equal IDs in the same
directory share a single installation and retirement obligation. A changed
snapshot uses another directory. Keep both executables and receipts through
a rollout. Never overwrite an active generation.

* Install exclusively creates `.bffi-<embeddedId>` beside the executable.
  Both directories must be canonical, owned by the current user and mode
  0700. Files are native.so and a UUID owner marker, each 0400. Bytes must
  match the embedded length and SHA-256 before writing and after reading.
* Import and open never install. Each open and openCallbacks checks the
  two-file inventory, ownership, modes, regular single links, marker and
  library digest before normal loader checks and dlopen. No path, tool or
  replacement library can be supplied to these functions.
* Install and retire require a fresh main thread before opening the module.
  Retirement also requires the matching receipt and verified inventory.
  Only the two known files and empty generation directory are removed.
  No recursive removal, automatic cleanup or recovery runs. Leave partial
  installations, missing receipts and uncertain ownership for offline review.

The operator must exclude competing writers, including same-user writers,
and stop all processes, Workers and descendants before maintenance. The
offline assertion cannot prove quiescence. A receipt identifies an install
and provides no authentication against a local writer. Verify release
authenticity independently. No hostile filesystem races, automatic leases,
static linking or cross-platform deployment are covered. Keep a sidecar
when exclusive offline maintenance cannot be guaranteed.

See the [standalone lab](BUN-STANDALONE-LAB.md) for a complete example.

## Reproduce

From the repository root with Rust 1.98.0 and Bun 1.5.0 installed, run
`bun install --frozen-lockfile` and
`BFFI_E2E=1 bun test packages/bffi/test/*plugin*.test.ts`.
Repeat with Bun 1.4.2 for the regular bundle. The harness copies
`packages/bffi/test/testdata/plugin-fixture` to a fresh directory, uses
this checkout's Rust facade, checks the generated types on Bun 1.5, relocates the
outputs and executes them in child processes.

## Optional fast-1 profile

Select `profile = "fast-1"` in the Rust aggregate and `profile: "fast-1"` in the ABI 2 client or project. The CLI accepts `--profile fast-1`. Keep full-1 as the default. See [binding, shutdown and rollback](FAST-1.md).
