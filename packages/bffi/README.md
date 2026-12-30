# @z2net/bffi

**0.3.0 is an unpublished candidate for stable release.** Bun 1.5.x is primary
(pin 1.5.0), with best-effort 1.4.x support from 1.4.2. Rust 1.88.0
is the declared source minimum. See [release gates](https://github.com/z2net/bffi-rs/blob/02f6372b3a0536d661f98ecdef9a6225e6f3298b/docs/CI-CD.md#candidate-evidence).
Development pins Rust 1.98.0. Prebuilt users need no Rust toolchain.

New bindings select **full-1** (ABI 2, schema 3, wire 3, E2).
Keep config `bffi: 1`. Omitted `abi` selects 2. For a v1 project add
`abi: 1` to its config, use `--abi 1` for standalone CLI commands and
`load(oldSource, oldPath, { abi: 1 })` for legacy JSON text. Leave old
descriptors and generated `createApiFromJson` imports intact. Conflicting
selections fail. There is no automatic downgrade. Only open trusted local
libraries. Their initializers run before a probe can reject them.

Use the local package or its staged tarball. For an explicitly built
fast-1 image (ABI 2, schema and wire 4, error version 3) call `load(source, path, { profile: "fast-1" })`. Keep the
matching descriptor and binary together. Never retry with another profile.

## Full-1 loader

Read the canonical file as text. Use `generate(source)` for a typed module
exporting `Api`, `Types`, `contract` and `load(path)`. The generic interface
uses dynamic members. For example, given trusted reference paths:

```ts
import { load, manageSession } from "@z2net/bffi";
const source = await Bun.file(descriptorPath).text();
const api = load(source, libraryPath);
const session = manageSession(api);
try {
  session.run(a => {
    if (typeof a.add !== "function") throw new Error("missing add");
    console.log(a.add(20, 22));
  });
} finally {
  while (await session.close({ pump: api.pump, timeoutMs: 500 }) !== "closed") {
    await Bun.sleep(10);
  }
}
```

Drain on the original owner. Disposal alone requests close. Keep Worker
handoffs destination-bound. An expired Weak upgrades to null and a stale
ticket fails. Use sync iteration only for iter, async iteration for
pull/push. Require explicit trust for plugin builds.

## Legacy API and earlier experimental profiles

Use `@z2net/bffi/legacy` for createApi, renderModule and inspect.
The following v1 examples assume config `abi: 1` and CLI `--abi 1`.

Bun-only typed loader and build pipeline for
[bffi-rs](https://github.com/z2net/bffi-rs) native modules. You write
a Rust `cdylib`, annotate its functions with `#[bffi]` / `#[bffi_async]`
/ class macros, and this package turns it into a fully typed
TypeScript API - no per-function bindings written by hand, ever.

```
Rust crate  ──cargo build──►  cdylib (.dll/.so/.dylib)
    │
    └── emit-json ──►  .bffi/bffi.api.json   (schema v1: every export, typed)
                              │
@z2net/bffi  ─────────────────┼──  validate ──► .bffi/api.gen.ts (typed TS)
                              └──  dlopen ────►  typed Api object
```

- **Bun only** (>= 1.4.2, enforced at import time - see
  [Version gate](#11-the-version-gate)); no Node.js or Deno support.
- **Zero runtime dependencies.** Everything is built on `bun:ffi`,
  `Bun.file`/`Bun.write`, `Bun.resolveSync` and standard Web APIs.
- License: MIT ([LICENSE](https://github.com/z2net/bffi-rs/blob/02f6372b3a0536d661f98ecdef9a6225e6f3298b/packages/bffi/LICENSE)).

For 0.3.0, use the local workspace until publication. See the
[checkout example](https://github.com/z2net/bffi-rs/blob/02f6372b3a0536d661f98ecdef9a6225e6f3298b/README.md#getting-started).

The quickest possible look - the [sqlite
example](https://github.com/z2net/bffi-examples/tree/main/sqlite):

```ts
import { bffi } from "@z2net/bffi";
import type { Api } from "./.bffi/api.gen.ts";

const api: Api = await bffi();          // build -> json -> gen -> resolve -> dlopen
api.exec(api.open(":memory:"), "SELECT 1");
```

The rest of this document explains every step and every subtlety of
that arrow chain.

---

## 1. The mental model

In ABI 1 the framework splits a native module into **two artifacts plus one
config**:

| Artifact | Producer | Consumer |
| --- | --- | --- |
| the **cdylib** (`bffi_mylib.dll` / `libbffi_mylib.so` / `.dylib`) | `cargo build --release -p <crate>` | `bun:ffi.dlopen` (inside this package) |
| the **loader JSON** (`.bffi/bffi.api.json`, schema v1) | the crate's `emit-json` binary, from the one explicit `ModuleDef` aggregation | validation + codegen + dlopen declarations |
| the **config** (`.bffi/bffi.json`) | you (or `bffi init` from `@z2net/bffi-cli`) | the pipeline: what to build, what to generate, where the binary lands |

Every export declared in the loader JSON crosses the C ABI in ONE
uniform shape:

```
u32 bffi_<name>(<params in ABI order>, __ret: *mut <slot>) -> ErrorCode
```

- the return is ALWAYS the status code (`0` = ok);
- the actual result travels through the trailing `__ret` OUT-PARAMETER
  (buffer/string/task returns return a `u64` HANDLE in `__ret`, not
  the value);
- a non-zero status means the thread-local LAST ERROR holds a
  readable `BffiError` - drained through the `bffi_error_*` exports.

This uniformity is what lets ONE generic loader drive ANY module:
the JS side never needs per-function knowledge beyond the JSON.

## 2. The one-call pipeline

```ts
const api: Api = await bffi({ config: ".bffi/bffi.json" });
// individual steps are exported too: bffiBuild / bffiGenerate
```

`bffi()` executes five steps; each is idempotent and re-runnable:

1. **Locate the project root** - an explicit `config` path wins;
   otherwise the working directory is walked UPWARDS until a
   directory containing `.bffi/bffi.json` is found.
2. **Cargo build** - selects `<crate.dir>/Cargo.toml` via
   `--manifest-path`, and the configured package via `-p <crate.name>`.
   Both Cargo and artifact lookup use `crate.targetDir` (project-root
   relative) or `<crate.dir>/target` by default. If `crate.emitJsonBin`
   is configured, Cargo runs it after compilation with the absolute loader
   JSON path; otherwise the crate retains its own JSON generation workflow.
   Both subprocesses stream output and are skipped with `{ skipBuild: true }`. When the config sets `debug: true`, the
   subprocess receives `BFFI_DEBUG=1` (Rust-side debug shims run
   WITHOUT the `catch_unwind` boundary - panics abort and are easy to
   debug; release shims convert panics into `ErrorCode::Panic`).
3. **Read + validate the loader JSON** (`.bffi/bffi.api.json` by
   default; configurable through `files[0]`). This legacy example expects descriptor schema 1.
   Full-1 requires schema 3 and fast-1 requires schema 4.
4. **Generate `.bffi/api.gen.ts`** - a deterministic render of the
   schema (fixed header, LF endings, canonicalized field order; the
   write is SKIPPED when byte-identical so module caches stay warm).
   The generated module imports `@z2net/bffi` BY PACKAGE NAME and
   exports `createApiFromJson(libraryPath)` + the `Api` type.
5. **Resolve + dlopen** - `<crate.targetDir>/release/[lib]<binary>.<ext>`
   (extension per running platform, `config.os` may override), then
   `dlopen` with declarations built from the schema + the
   `features` block, and build the typed API object.

Live walkthrough:
[sqlite](https://github.com/z2net/bffi-examples/tree/main/sqlite).

## 3. The config (`.bffi/bffi.json`), field by field

| Field | Type | Meaning |
| --- | --- | --- |
| `bffi` | `1` | Required config version for every descriptor schema |
| `abi` | `1` or `2` | Defaults to 2. Set 1 for legacy JSON and `createApiFromJson`. |
| `profile` | `"full-1"` or `"fast-1"` | ABI 2 only. Defaults to full-1. Must match the image and descriptor. |
| `version` | string | the stack version (informational) |
| `module` | string | module name; lands in the generated file header and the schema |
| `os` | `"auto" \| "win32" \| "linux" \| "darwin"` | binary-resolution override (`auto` = running platform) |
| `libc` | `"auto" \| "glibc" \| "musl"` | Linux libc override for platform-package resolution (Alpine: `musl`) |
| `debug` | boolean | forwards `BFFI_DEBUG=1` to cargo + verbose logs |
| `bun` / `rust` | string | executables for spawned subprocesses (`bun`, `cargo`) |
| `crate.dir` | string | crate directory relative to the root (`"."` when the crate IS the root) |
| `crate.name` | string | cargo package name (the `-p` flag) |
| `crate.binary` | string | cdylib base name WITHOUT extension/lib prefix (`bffi_mylib`) |
| `crate.targetDir` | string? | target dir relative to the project root; default `<crate.dir>/target`; shared workspaces can point to their target dir |
| `crate.emitJsonBin` | string? | Cargo binary to run after build; receives the absolute loader JSON output path as its first argument. Omit for a custom `build.rs` workflow. |
| `features` | object? | Legacy ABI 1 built-in export groups the crate actually expands: `runtime` (default true), `callbacks` (opt-in), `async` and `stream` (inferred from descriptors unless configured) - **must match the `*_abi!()` macros the crate expands**, because `bun:ffi` throws at dlopen on any declared-but-missing symbol |
| `generate.apiGen` / `generate.outFile` | boolean / string | codegen on/off (default on) and the output file (`api.gen.ts`) |
| `generate.runtime` | string | Override the runtime module imported by generated code |
| `files` | string[] | the working files inside `.bffi` (`[bffi.api.json, api.gen.ts]`); `files[0]` is the loader JSON the pipeline reads |
| `libraryPath` | string \| null | explicit dlopen path - skips resolution entirely (tests, prebuilt platform packages) |

A real config:
[sqlite/.bffi/bffi.json](https://github.com/z2net/bffi-examples/blob/main/sqlite/.bffi/bffi.json).

## 4. How ONE call crosses the boundary

Take `#[bffi] pub fn open(path: &str) -> Result<u64, SqliteError>`
(the sqlite example,
[lib.rs](https://github.com/z2net/bffi-examples/blob/main/sqlite/src/lib.rs)).
The macro generates the shim `bffi_open(path_ptr: *const c_char,
__ret: *mut u64) -> u32`; the loader generates the JS wrapper. A call
then flows:

1. **Arguments are encoded.** Each schema parameter carries an `abi`
   name; the encoder maps JS values onto `bun:ffi` argument kinds:
   - `bool` -> `u8` (`true` = 1) - bun:ffi has no native bool;
   - `ptr_len` (`&[u8]` / `Vec<u8>`) -> TWO arguments (`ptr`, `len`);
     an EMPTY `Uint8Array` becomes `null` + `0` because bun:ffi
     REJECTS empty TypedArrays as pointers;
   - `cstring` (`&str` / `String`) -> passed verbatim; strings are
     UTF-8 by contract, bun:ffi does the NUL termination;
   - `i64`/`u64` -> `bigint` (exact; never through `number`);
   - everything else (`i8..i32`, `u8..u32`, `f32`, `f64`) -> `number`.
   The argument COUNT is validated against the schema first
   (`open: expected 1 argument(s), got 2`).
2. **The symbol is invoked** through the untyped dlopen table; every
   accessor goes through `sym()` so a missing export is a loud
   "missing export: bffi_open", never an `undefined` call.
3. **Status check.** Non-zero => `takeError()` drains the thread-local
   last error and THROWS it. The drained `Error` carries:
   - `message` - the Rust `Display` text;
   - `cause` - the optional domain SOURCE string (the `E` of
     `Result<T, E>`);
   - the JS constructor is chosen by `bffi_error_name`
     (`1` Error / `2` TypeError / `3` RangeError).
   A non-zero status WITHOUT a stored error still throws
   (`<export> failed: <code>`), never silently passes.
4. **The out-slot is read** and transported by the RETURN ABI:
   - `void` -> `undefined`;
   - primitive slots (`i32`, `u64`, ...) -> `number` / `bigint`;
   - `buffer` returns a transient handle. The default reader queries length,
     copies from the native view into a fresh JS array and frees the
     handle. With a rebuilt library, pass `{ bufferCopyRelease: true }`
     to `createApi(manifest, path, options)` or to a regenerated
     `createApiFromJson(path, options)`. The reader then obtains the length
     and transfers the handle with the native copy-and-release call.
     Strings use UTF-8. Nullable descriptors distinguish a zero handle
     (`None`) from a live handle holding zero bytes.
   - `task` (async returns) -> the `u64` handle goes to
     [`wrapTask`](#7-async-tasks-promises-and-the-pump) and the call
     returns a `Promise`.

Type mapping table (schema `ts`/`abi` -> JS):

| Rust | `ts` | `abi` | JS type |
| --- | --- | --- | --- |
| `i8..i32`, `u8..u32`, `f32`, `f64` | `number` | width | `number` |
| `i64`, `u64` | `bigint` | width | `bigint` |
| `bool` | `boolean` | `bool` (`u8` on the wire) | `boolean` |
| `&str`, `String` | `string` | `cstring` / `buffer` | `string` |
| `&[u8]`, `Vec<u8>`, `CopiedBuf` | `Uint8Array` | `ptr_len` / `buffer` | `Uint8Array` |
| `Vec<T>` (supported items), records, enums | named / `T[]` | `ptr_len` / `buffer` | array / object / variant |
| data-carrying enum variant | `{ kind, ... }` union member | `ptr_len` / `buffer` | `{ kind: "Name", ... }` |
| `Option<String>` / `Option<CopiedBuf>` | `string \| null` / `Uint8Array \| null` | `buffer` | `string \| null` / `Uint8Array \| null` |
| `Option<&str>` | `string \| null` | `cstring` (NULL = `None`) | `string \| null` |
| `Option<&[u8]>` | `Uint8Array \| null` | `opt_ptr_len` (`ptr`+`len`+flag) | `Uint8Array \| null` |
| `Option<prim>` / `Option<bool>` | `number \| null` / `boolean \| null` | `opt_number` (`f64`+flag) | `number \| null` / `boolean \| null` |
| `Option<i64>` / `Option<u64>` | `bigint \| null` | `opt_i64` / `opt_u64` (width+flag) | `bigint \| null` |
| `Option<record>` / `Option<Vec<T>>` | `T \| null` | `ptr_len` (`len == 0` = `None`) | `T \| null` |
| generic instantiation (`bffi_impl_wire!`) | named alias (like a record) | `ptr_len` / `buffer` | object |
| async fns | `Promise<T>` | `task` | `Promise<T>` |
| classes | - | - | constructor + methods + `release()` (a `FinalizationRegistry` releases the native handle on GC; `release()` releases early and unregisters) |

The generated `api.gen.ts` also exports a NAMED type for every record
and enum entry (explicit instantiations included):
`export type Shape = TsOf<"Shape", typeof moduleJson>;` - import the
exact type instead of digging through parameter introspection.

## 5. Runtime exports for legacy crates

The crate (not this package!) expands `bffi_build::bffi_runtime_abi!()`,
which emits the ten symbols the loader needs on EVERY module:

- `bffi_error_take_last` / `bffi_error_name` / `bffi_error_message_ptr`
  / `bffi_error_message_len` / `bffi_error_cause_ptr` /
  `bffi_error_cause_len` / `bffi_error_free` - the error drain
  (take MOVES the thread-local error into a readable slot; free
  releases it; pointers are valid only until free);
- `bffi_buffer` / `bffi_buffer_length` - the transient-buffer pair;
- `bffi_types_free` - the shared release for both tables.

They are declared automatically (the `runtime` feature, default on).

## 6. The wire codec

Callbacks and async payloads share ONE byte format -
`[tag: u8][payload]`, little-endian
(`bffi_types::wire` on the Rust side):

| Tag | Value | Payload |
| --- | --- | --- |
| `Unit` | 0 | (none) |
| `I32` | 1 | 4 bytes LE |
| `I64` | 2 | 8 bytes LE, exact bigint - no `f64` narrowing |
| `F64` | 3 | 8 bytes LE |
| `Bool` | 4 | 1 byte |
| `Str` | 5 | `u32` LE length + UTF-8 bytes |
| `Bytes` | 6 | `u32` LE length + raw bytes |

Encoding side: an integral `number` fitting i32 encodes as `I32`,
otherwise `F64`; a `bigint` encodes as `I64` (out-of-range throws);
an empty argument list is the single-byte Unit record. Decoding side:
`Bytes` are COPIED out (the source buffer is transient).

## 7. Async: tasks, Promises and the pump

`#[bffi_async]` on the Rust side generates a spawn shim returning a
`u64` TASK HANDLE; the schema marks the return as `task`, and the
loader wraps every handle into a `Promise` via `wrapTask(lib, task)`:

- two bun:ffi `JSCallback`s are created - the resolver `(u64) -> void`
  and the rejector `(cstring) -> void` (JSCallback does not know
  `"undefined"`, so `void` it is);
- `bffi_async_attach(task, resolvePtr, rejectPtr, __ret)` registers
  the pair; a second attach on a running task is rejected
  (`InvalidArgument`, "already attached"). Completed attached handles
  are retired, so later operations return `InvalidHandle`;
- when the Rust future completes, the value is wire-encoded into a
  transient buffer and a job is enqueued onto the EVENT LOOP; the job
  runs on the JS thread during a drain and calls the trampolines;
  the promise settles and the payload is decoded + freed. Both
  trampolines stay rooted until delivery, and are closed on a later
  macrotask (never on the native callback stack). A failed attach
  closes the newly created pair immediately.

**The pump contract.** Bun's tick cannot be hooked from native code,
so deliveries happen ONLY while the JS side drains the loop. The
loader never starts a hidden interval; instead:

```ts
import { pumpUntil } from "@z2net/bffi";
await pumpUntil(api.compute(5), () => api.loopPump());
// loopPump is YOUR export over bffi_event_loop::pump()
```

`pumpUntil` calls `pump()` after every macrotask until the promise
settles. A live, complete demonstration (values, strings, domain
errors, panics, timeouts, cancellation, the raw-handle path):
[async](https://github.com/z2net/bffi-examples/tree/main/async).

Cancellation is COOPERATIVE: `bffi_async_cancel` drops the future at
its next poll boundary (blocking code inside is not interrupted) and
rejects the attached promise with "task cancelled".
API disposal requests cancellation of outstanding async tasks but
does not retract already queued deliveries: continue pumping until
their promises settle before stopping the loop or terminating the isolate.
An unattached Rust task is retained for late attachment; Rust callers
that do not intend to attach must explicitly call `discard(handle)`.

## 8. Callbacks: both directions, one thread rule

The generic callback ABI (four exports the crate expands via
`bffi_callback::bffi_callback_abi!()`) plus four JS helpers:

| Helper | Direction | What it does |
| --- | --- | --- |
| `setJsThread(lib)` | - | registers the CALLING thread as a JS thread (multi-isolate; idempotent). `bffi()` AUTO-BINDS the loading isolate when the module ships the callback surface - the manual call is only needed for advanced setups |
| `unsetJsThread(lib)` | - | deregisters the CALLING thread (a Worker calls it before exiting; idempotent) |
| `bindJsCallback(lib, sig, fn)` | Rust -> JS | wraps `fn` into a `JSCallback` (`sig.ret`/`sig.params` are `"i32" \| "i64" \| "u64" \| "f64" \| "bool" \| "string"`), stores the pointer under a fresh handle; returns `{ handle, revoke() }` |
| `invokeCallback(lib, handle, ...args)` | JS -> Rust | wire-encodes `args`, invokes the native body registered by the crate, decodes the result |
| `revokeCallback(lib, handle)` | both | terminal revocation - a dead handle never resurrects; the second revoke throws |

As of 0.2.0 the value kinds crossing the callback boundary are
`i32`, `i64`, `u64` (exact, a non-negative `bigint` in JS even above
`i64::MAX`), `f64`, `bool` and `string` (a `cstring` both directions;
a returned pointer is call-scoped and copied out immediately).
Composites (arrays, records) cannot cross the raw JSCallback call -
`invokeCallback` carries them through the wire channel in the
JS -> Rust direction.

Subtleties worth knowing:

- **The thread gate.** While the process is UNBOUND every caller is
  admitted; once `setJsThread` ran anywhere, invocations from other
  threads are rejected with `WrongThread (12)`. There is no unbind.
- **`invoke_wait` crosses the gate - by marshalling, not by
  breaking it.** The native side can call a bound callback from ANY
  thread: the call is enqueued onto the bffi event loop, the
  calling thread parks with a mandatory timeout
  (`ErrorCode::Timeout = 15`), and the callback executes on the JS
  thread during the pump. This is how GUI-library handlers (wry et
  al.) reach JavaScript - see
  [docs/BINDING-GUI.md](https://github.com/z2net/bffi-rs/blob/02f6372b3a0536d661f98ecdef9a6225e6f3298b/docs/BINDING-GUI.md)
  and `bffi::invoke_wait` in
  [CALLING-CONVENTION.md section 9.1](https://github.com/z2net/bffi-rs/blob/02f6372b3a0536d661f98ecdef9a6225e6f3298b/crates/bffi/CALLING-CONVENTION.md).
- **Revocation while waiting is safe.** `invoke_wait` re-checks the
  handle inside the marshal job: a revoked handle surfaces as
  `InvalidHandle` through the slot, never a dead-pointer call.
- **Signature mismatches** (arity or tag shape) surface as
  `InvalidArgument (11)` with an "expected i32(i32), got ..." message.
- Booleans cross callbacks as `u8` (`1`/`0`) - same as the ABI.

Both directions live in
[callbacks](https://github.com/z2net/bffi-examples/tree/main/callbacks).

## 9. The event loop

`enqueue` (always works until stopped), `marshal` (requires a RUNNING
drain - otherwise `WrongThread`), `pump` (non-blocking drain),
`run` (blocking drain for a dedicated thread), `stop` (sticky). This
package does not drive the loop for you: async deliveries arrive
while YOU pump (see §7). The mechanics, including the exactly-once
guarantee and the sticky stop:
[event-loop](https://github.com/z2net/bffi-examples/tree/main/event-loop).

### Closing an owned API

Import `manageSession` from `@z2net/bffi/runtime` or `@z2net/bffi`.
Transfer an API exclusively and start work synchronously inside `session.run`.
Observe promise rejections before requesting shutdown. On the owner thread,
`await session.close({ pump, timeoutMs: 500 })` drains with the supplied
nonblocking pump. After `pending` or `timeout` keep the isolate alive and
retry. `closed` covers tracked JS resources only. The library stays loaded.
Dispose class instances separately. See [session ownership](https://github.com/z2net/bffi-rs/blob/02f6372b3a0536d661f98ecdef9a6225e6f3298b/docs/SESSION-LIFECYCLE.md).

## 10. Platform packages (napi-rs style)

Prebuilt binaries ship as per-platform npm packages, napi-rs style:

```
@scope/mylib                          (pure TS; pins every platform below EXACTLY in optionalDependencies)
@scope/mylib-win32-x64-msvc           (bffi_mylib.dll;        os: win32,  cpu: x64)
@scope/mylib-win32-arm64-msvc         (bffi_mylib.dll;        os: win32,  cpu: arm64)
@scope/mylib-linux-arm64-musl         (libbffi_mylib.so;      os: linux,  cpu: arm64, libc: musl)
@scope/mylib-linux-x64-gnu            (libbffi_mylib.so;      os: linux,  cpu: x64,  libc: glibc)
@scope/mylib-linux-x64-musl           (libbffi_mylib.so;      os: linux,  cpu: x64,  libc: musl)
@scope/mylib-linux-arm64-gnu          (libbffi_mylib.so;      os: linux,  cpu: arm64, libc: glibc)
@scope/mylib-darwin-aarch64           (libbffi_mylib.dylib;   os: darwin, cpu: arm64)
@scope/mylib-darwin-x64               (libbffi_mylib.dylib;   os: darwin, cpu: x64)
```

npm/Bun installs only the package matching `os`/`cpu`/`libc`
(optional dependencies can be skipped - that is expected and must
not break the install). Resolution:

```ts
import { resolvePlatformBinary } from "@z2net/bffi";
const path = await resolvePlatformBinary("@scope/mylib", { abi: 2, binary: "bffi_mylib" });
// Bun.resolveSync("@scope/mylib-<triple>", from) -> entry's directory
// -> <dir>/[lib]<binary>.<ext>                   (the ARTIFACT CONVENTION)
```

- Pass `abi: 2` for strict platform integrity and automatic Linux libc
  detection. Omitting both ABI and profile on this low-level resolver
  retains legacy behavior. For fast-1 include `profile: "fast-1"`.
- the binary INSIDE the platform package follows the artifact
  convention `[lib]<binary>.<ext>` - `bffi pack`
  ([@z2net/bffi-cli](https://github.com/z2net/bffi-rs/blob/02f6372b3a0536d661f98ecdef9a6225e6f3298b/packages/bffi-cli/README.md))
  renames the cdylib accordingly;
- direct `resolvePlatformBinary` calls default to `process.cwd()`. Pass
  `from: import.meta.dir` in a package that owns the optional dependency,
  as the reference `createNative()` does. Legacy ABI 1 defaults to GNU even with
  `libc: "auto"`. Select musl explicitly when needed. ABI 2 detects mapped libc on Linux and requires an explicit choice on ambiguity.
- If resolution fails, check the package name, lookup directory, pinned
  version and optional dependency settings. Compare a clean install before
  updating a lockfile that omits the platform package.

See the reference package layout in
[packages/native](https://github.com/z2net/bffi-rs/blob/02f6372b3a0536d661f98ecdef9a6225e6f3298b/packages/native/README.md)
(`@z2net/bffi-native` + eight platform packages).

## 11. The version gate

`engines.bun` in package.json is advisory; the library ENFORCES
`>= 1.4.2` at import: `assertBunVersion()` runs in the public entry
and throws `@z2net/bffi requires Bun >= 1.4.2; found <version>`.
The comparison is numeric (so `1.10.0` > `1.4.2`) and intentionally
avoids `Bun.semver` (which postdates the older runtimes the gate
rejects). The CLI prints the same message and exits `2`.

## 12. Legacy ABI 1 rules

1. **Every result crosses via an out-parameter**; the C return is
   always the status. A declared arity mismatch at the JS call site
   throws before the FFI call.
2. **Copy-by-default, everywhere.** Returned bytes are copied before
   the native free; `&[u8]` parameters borrow for the call only.
   (A deliberate zero-copy door exists on the Rust side,
   `bffi::unsafe_zero_copy`, and is never the default.)
3. **Empty `Uint8Array` arguments travel as a NULL pointer with
   `len == 0`** - bun:ffi rejects empty TypedArrays as pointers.
4. **Zero handle means `Option::None`** for a nullable buffer return.
   A nonzero handle can represent a present payload of zero bytes.
5. **Strings are UTF-8, canonical.** bun:ffi cstrings handle the NUL
   termination; invalid UTF-8 is Rust-side `InvalidUtf8`.
6. **64-bit integers are `bigint`** - they never pass through
   `number`, on the ABI or in the wire codec.
7. **`JSCallback` `returns` is `"void"`** - bun:ffi does not know
   `"undefined"`.
8. **`bool` crosses as `u8`** on every layer (ABI, wire, callbacks).
9. **Errors are thread-local.** The last error is drained by the
   thread that observed the non-zero status; take MOVES it out
   (the second take gets `null`).
10. **The pump is the delivery driver** - without a drain, completed
    async tasks stay queued forever (by design; no hidden timers).

## 13. Package layout and subpath exports

```
src/
├── index.ts      public facade and version gate
├── inspect/      contract inspection               -> "@z2net/bffi/inspect"
├── legacy.ts     ABI 1 helpers                      -> "@z2net/bffi/legacy"
├── plugin/       trusted Bun builds                 -> "@z2net/bffi/plugin"
├── runtime/      wire codec, error drain, buffers, wrapTask/pumpUntil,
│                 callback helpers, streams, dispose, version gate
│                                                       -> "@z2net/bffi/runtime"
├── loader/       schema types, buildDeclarations, createApi/ApiOf,
│                 platform resolution               -> "@z2net/bffi/loader"
├── pipeline/     config v1, cargo build step, bffi() orchestrator
│                                                       -> "@z2net/bffi/pipeline"
└── codegen/      schema validation + the deterministic renderer
                                                          -> "@z2net/bffi/codegen"
```

`main`/`types` point at `src/index.ts` - TypeScript sources are
shipped as-is (Bun executes TS natively). The tests
(`bun test packages/bffi`) cover the codec round-trips, declaration
building, resolution and the API factory over a mock symbol table.

## 14. See it live

- [sqlite](https://github.com/z2net/bffi-examples/tree/main/sqlite)
  - the pipeline end-to-end on a real workload;
- [async](https://github.com/z2net/bffi-examples/tree/main/async)
  - Promises, timeouts, cancellation, the pump;
- [event-loop](https://github.com/z2net/bffi-examples/tree/main/event-loop)
  - the queue/drains/marshal mechanics;
- [callbacks](https://github.com/z2net/bffi-examples/tree/main/callbacks)
  - both callback directions, the thread gate, marshal delivery;
- [records](https://github.com/z2net/bffi-examples/tree/main/records)
  - records, enums, sequences, `Option` fields and returns;
- [streams](https://github.com/z2net/bffi-examples/tree/main/streams)
  - pull and push producers, backpressure, wake-driven delivery;
- [errors](https://github.com/z2net/bffi-examples/tree/main/errors)
  - typed errors with user codes (`e.code` / `e.name` / `e.payload`);
- [wry](https://github.com/z2net/bffi-examples/tree/main/wry)
  - a webview window driven from Bun - the GUI-binding reference
    ([docs/BINDING-GUI.md](https://github.com/z2net/bffi-rs/blob/02f6372b3a0536d661f98ecdef9a6225e6f3298b/docs/BINDING-GUI.md)).

## Legacy ABI 1 native error diagnostics

The JS type `BffiNativeError` extends `Error` structurally. Check the
optional `code`, variant `name`, `payload` and `nativeStack` after narrowing
the caught value. Native status takes priority over an optional user code.
The optional `stage` identifies `async.attach`, `async.reject` or `stream.next`.
Async rejection carries text only in this ABI. Synchronous rich error fields
are read independently when their accessors exist. The JS metadata adds
no required C symbols. Payloads can contain bigint and application data.
Avoid logging them wholesale.

## Local tooling

`await inspect("manifest.json", { compare: "other.json" })` from
`@z2net/bffi` reads metadata without loading a binary. Optional `library`
explicitly executes a trusted cdylib against the first schema. The v1
manifest contains ABI and TypeScript metadata. Rust signatures are absent.
Read `comparison?.structuredChanges` for classified differences. See the
[inspector contract](https://github.com/z2net/bffi-rs/blob/02f6372b3a0536d661f98ecdef9a6225e6f3298b/docs/ABI-INSPECTOR.md).

For the separate [experimental static contract](https://github.com/z2net/bffi-rs/blob/02f6372b3a0536d661f98ecdef9a6225e6f3298b/docs/SCHEMA-V2.md),
seal the Rust body with `sealContractV2` and read it with `inspectV2`.
This API rejects a library argument. Use --abi 1 for legacy CLI inspection.
Use `bffi inspect --v2 module.json --json` for a bounded-1 manifest.
Only pass `--library` for a trusted local binary. The optional
[registry-v1 snapshots](https://github.com/z2net/bffi-rs/blob/02f6372b3a0536d661f98ecdef9a6225e6f3298b/docs/RUNTIME-DIAGNOSTICS.md)
require a live owner and a library exporting the companion.
For additional observations open the owner with `diagnostics: "activity-v1"`
and call `runtimeSnapshot({ api, activity: true, memory: false })`. Native
poll counts require a live companion. Loader counts cover registered Rust
handlers and delivered errors only. Missing native counts remain unavailable.

For a trusted local library implementing the separate
[bounded-1 profile](https://github.com/z2net/bffi-rs/blob/02f6372b3a0536d661f98ecdef9a6225e6f3298b/docs/RUNTIME-V2.md),
use `inspectRuntimeV2`, `loadRuntimeV2` or `renderRuntimeV2` from the package
root. The original aggregation accepts one u64 bigint, returns u32 numbers and
supports one error family with positional u64 fields. A pull stream can
yield an error item and continue. Producer failure rejects a pull and ends
the stream. Keep pumping after disposal until tasks settle and allow the
next turn for callback cleanup. Disposal does not confirm native shutdown.

For a rebuilt library, pass `{ lifecycle: "owner-v1", limit: 32 }` as the
third argument of `loadRuntimeV2` or second argument of generated `load`.
With this experimental option, `await manageSession(api).close({ pump: api.pump, timeoutMs: 500 })`
returns `"closed"` after native acknowledgement and JS cleanup for this
context. Retry `"pending"` or `"timeout"` on the owning isolate. The shared
executor keeps running. Old libraries reject the explicit option. The
manifest digest does not advertise these symbols.

For the alternative [typed aggregation](https://github.com/z2net/bffi-rs/blob/02f6372b3a0536d661f98ecdef9a6225e6f3298b/docs/TYPE-SUPPORT.md),
use `loadRuntimeV2(source, library, { typed: true })`. For managed calls
include `typed: true` alongside `lifecycle` and `limit` in the same options.
Generated `load` selects the typed form from the manifest and accepts
the usual owner options. The sync-only fixture uses framework E1 errors.
Mixed bindings support sync, tasks and ready pull iterators in one typed
aggregation. Check `moduleId`, `errorId` and `code` together. An error item
can be followed by a value. A producer failure rejects one pull and ends
the iterator. Typed pull returns up to 1,024 items per native chunk,
with a 64 MiB ceiling including framing. JS still consumes one item per
`next()`. A push binding requires `owner-v1` for the entire aggregation.
Use `pumpUntil` for pending reads and continue pumping through managed
close. Each push stream drives one cooperative Rust iterator with a
queue limited to 256 entries and 64 MiB of serialized items. Typed
classes also require owner-v1. Experimental `async_owned` methods keep an
admitted task alive after instance release. Registered `callback` handlers
are synchronous JS-to-Rust calls with a revocable owner ticket. Regenerate
bindings for the matching manifest. Arbitrary JS callback parameters,
external senders and native stacks remain unsupported.

The optional second argument of `bffiPlugin` receives `modules` and
`compilerOptions.paths` for the imported aliases after a successful build.
Keep declaration snapshots while projects reference them. Use
`maintainBffiCache` only offline with an explicit selection.

Import `bffiPlugin` from `@z2net/bffi/plugin` for Bun.build. Install
`@types/bun@1.5.0` as a dev dependency for Bun 1.5 registry declarations. Register
aliases in `modules` with an absolute project `root`, `trust: "explicit"`
and a `crateDir`, `package`, `binary` and `emitter` per entry. Import
`open` from the chosen alias. For the original single-crate form specify
`trust: "explicit"`, absolute `crateDir`, Cargo `name`, `binary` and
`emitJsonBin`. Import `open` from `bffi:local` in the entry point and
ship the generated library beside the bundle by default. Experimental
`assetBase: "embedded"` targets trusted Linux x64 AOT builds on Bun 1.5.x.
Install explicitly in a private directory and retire offline only after
all readers exit. Only Bun 1.5.0 was exercised. Cargo may execute build
scripts. See the [guide](https://github.com/z2net/bffi-rs/blob/02f6372b3a0536d661f98ecdef9a6225e6f3298b/docs/BUN-PLUGIN.md).

bffi designates Bun 1.5.x as its LTS line for active development.
Bun 1.5.0 is pinned for development, required CI and releases. Bun 1.4.x
from 1.4.2 is best effort (BE). Keep existing fallbacks without a separate
legacy implementation or dependencies. These labels describe bffi policy
and imply no upstream LTS designation or guarantee for untested versions.

## Optional fast-1 profile

Select `profile = "fast-1"` in the Rust aggregate and `profile: "fast-1"` in the ABI 2 client or project. The CLI accepts `--profile fast-1`. Keep full-1 as the default. See [binding, shutdown and rollback](https://github.com/z2net/bffi-rs/blob/02f6372b3a0536d661f98ecdef9a6225e6f3298b/docs/FAST-1.md).
