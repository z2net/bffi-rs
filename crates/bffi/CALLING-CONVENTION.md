# bffi-rs C ABI calling convention

## ABI 2 full-1

Use the [control table](../../docs/adr/ADR-W17-r2.md#contract) for exact
C prototypes. The 64-byte little-endian BFF2 probe holds five u32 values
(2, 3, 3, 2, 2), a u64 mask at 24 and the 32-byte digest at 32.
Short capacity returns 10 without partial writes. Resolve the complete
symbol set before opening an owner. One image has one v2 probe.

`bffi_full1_call(owner,index,self,p,len,out,err)` returns u32 status.
Owner, self, length and tickets are u64, index is u32. Set self to zero
for free functions. Supply separate zeroed u64 slots for output and E2.
For reference add, direct_0 takes u64 owner, two u32 arguments and those
two pointers. Direct bool uses u8 and i64/u64 require bigint in Bun.
Never retry a dispatch. A direct success needs no transient frame.

An exclusive call adds a zeroed u32 admission slot before out. After
admission take/box consumes even on error. Handoff instead transfers
a shared reference to a registered destination. Ordinary buffer controls
return status without recursive E2. See [wire](../../docs/WIRE-VALIDATION.md)
and [shutdown](../../docs/SESSION-LIFECYCLE.md).

## Legacy ABI 1

> Reference for legacy ABI 1 crossings. The
> generators (`#[bffi]`, `#[bffi_async]`, `#[bffi_stream]`,
> `#[bffi_class]`/`#[bffi_impl]` in `bffi-macros`, `bffi_runtime_abi!()`
> in `bffi::build`) implement
> exactly this contract; their READMEs link here instead of restating
> it. Sources of truth above this document: `docs/DESIGN.md` §6 and
> `AGENTS.md`.

**Status:** P2. Covers function shims (P1), the runtime exports
(P2), class method shims, borrowed `&[u8]` buffer parameters, wire
payloads (records/enums/sequences), and `Option` parameters (sync
paths). Structs-by-value and cstring _returns_ are future work (see
"Non-goals").

---

## 1. General shape

- Every export is `pub extern "C"`, `#[unsafe(no_mangle)]` (edition
  2024 attribute form), thin: it converts arguments, calls one Rust
  function, writes the result, returns the status.
- The C ABI cannot return `Result`. Failures cross as a numeric
  [`ErrorCode`] return; details travel through the thread-local
  last-error slot (`bffi_core::set_last_error`), which the JS side
  drains with `bffi_error_take_last` after observing a non-zero code.
- Symbol names are snake_case with the `bffi_` prefix; user function
  `foo` -> shim `bffi_foo`. Names must be unique process-wide (they are
  `#[no_mangle]`); a collision is a link error, reported by the linker.

## 2. Build profile policy (DESIGN §6.5)

| Build   | Body behavior                                                   |
| ------- | --------------------------------------------------------------- |
| debug   | runs bare; a panic escapes and aborts the process (easier debugging) |
| release | wrapped in `run_extern_body` (status returns) / `run_extern_body_or` (value returns): the panic becomes `ErrorCode::Panic` + a stored last error |

Both variants are generated under `#[cfg(debug_assertions)]` /
`#[cfg(not(debug_assertions))]` as two definitions of one symbol.

## 3. Parameters

| Rust type                  | C ABI shape                                | Notes |
| -------------------------- | ------------------------------------------ | ----- |
| `i8` `i16` `i32` `u8` `u16` `u32` `f32` `f64` `bool` | the primitive itself | by value |
| `i64` `u64`                | `i64` / `u64`                              | JS sees `bigint` |
| `Handle` (objects, buffers, callbacks) | `u64`                          | JS sees `bigint`; `0` = null |
| `&str`                     | `*const c_char`                            | NUL-terminated UTF-8 ("cstring"); validated by `bffi_types::str_view`, invalid UTF-8 -> `ErrorCode::InvalidUtf8` + last error |
| `&[u8]`                    | `ptr: *const u8` + `len: u64` pair (in parameter order) | borrowed view: bun:ffi keeps the `TypedArray` pointer valid for the duration of the call; null allowed iff `len == 0`; non-empty null -> `ErrorCode::NullPointer` + last error; the descriptor carries ONE `Uint8Array` parameter |
| record / enum              | `ptr: *const u8` + `len: u64` (wire payload) | decoded into owned data before the call; `len == 0` or null -> `ErrorCode::NullPointer` |
| `Vec<T>` (supported items) | `ptr: *const u8` + `len: u64` (wire sequence) | same framing as records; `len == 0` or null -> `ErrorCode::NullPointer` |
| `Option<&str>`             | `*const c_char`                            | NULL pointer = `None`; otherwise like `&str` |
| `Option<&[u8]>`            | `ptr` + `len` + `flag: u8` triple          | `flag == 0` = `None`; `flag != 0` behaves like `&[u8]` (`len == 0` stays `Some(&[])`) |
| `Option<prim>` / `Option<bool>` | `val: f64` + `flag: u8` pair          | `flag == 0` = `None`; every width is exact in `f64` |
| `Option<i64>` / `Option<u64>` | `val: i64` / `u64` + `flag: u8` pair   | JS sees `bigint \| null` |
| `Option<record>` / `Option<Vec<T>>` | `ptr` + `len` pair             | `len == 0` (or null) = `None` - the mirror of the `0`-handle return convention |
| `String`, `Vec` (owned), `Option<Option<T>>` | **not supported as parameters** | owned buffers are return-only; nested `Option` is rejected (`Option` parameters are sync-only: `#[bffi_async]` keeps its own owned matrix) |

## 4. Returns

| Rust result                    | C ABI shape                                         | Notes |
| ------------------------------ | --------------------------------------------------- | ----- |
| `()`                           | `-> ErrorCode`                                      | no out-parameter |
| primitive / `i64` / `u64`      | `-> ErrorCode` + trailing out-param `__ret: *mut T` | null `__ret` -> `ErrorCode::NullPointer` (no UB) |
| `String`, `Vec<u8>`, `CopiedBuf`, `Option` of these | `-> u64` handle into the buffer table | JS reads and releases via the default or opt-in transport in §5. Zero on success represents `Option::None`. A nonzero handle can hold zero bytes. Table failures return a nonzero status |
| record / enum / `Vec<T>` / `Vec<Vec<u8>>`, `Option` of a record or sequence | `-> u64` handle into the buffer table (wire-encoded payload) | the payload is one complete `[tag][payload]` wire record; `0` = `None` (the same empty-buffer convention) |
| `Result<T, E>`                 | like `T`; on `Err` returns the converted error's `status_u32()` (a derived user code 0x1000-0xFFFF replaces 13) | `E: Into<BffiError>`; the rich error (variant/payload) drains through the last-error channel (§11) |

Composite payloads (records and enums) are one `[tag][payload]`
wire record each. A record is `TAG_RECORD` + a `u32` field count +
one value record per field, positional. A unit-only enum is the bare
`TAG_STR` variant name. An enum with payload variants wraps EVERY
variant in the kind envelope: `TAG_RECORD` + a `u32` count of
`1 + fields` + the `TAG_STR` variant name + the payload fields
positionally (tuple variants are named `_0`.. in the descriptor).
The per-variant fields are part of the exports hash.

The out-parameter always comes **after** the regular parameters and is
named `__ret` (`__`-prefix: reserved for generated code).

`#[bffi_async]` returns always transport as a task handle; the task
payload encodes the promised value (`AsyncValue::Wire` carries a
pre-encoded composite record, byte-identical to the sync channel).

## 5. Runtime exports (generated by `bffi_runtime_abi!()`)

| Symbol                   | Signature               | Returns |
| ------------------------ | ----------------------- | ------- |
| `bffi_error_take_last`   | `() -> u64`             | handle of the drained last error (as a readable slot), `0` = none |
| `bffi_error_name`        | `(h: u64) -> u32`       | `1` = Error, `2` = TypeError, `3` = RangeError, `0` = invalid |
| `bffi_error_message_ptr` | `(h: u64) -> *const u8` | pointer to UTF-8 bytes, valid until `bffi_error_free` |
| `bffi_error_message_len` | `(h: u64) -> u64`       | byte length |
| `bffi_error_cause_ptr`   | `(h: u64) -> *const u8` | pointer to the UTF-8 cause bytes (the source's `Display` string), valid until `bffi_error_free`; null = no cause |
| `bffi_error_cause_len`   | `(h: u64) -> u64`       | byte length (`0` = no cause or invalid handle) |
| `bffi_error_free`        | `(h: u64) -> u32`       | `ErrorCode` value: `0` = Ok, `4` = InvalidHandle |
| `bffi_buffer`            | `(h: u64) -> *const u8` | pointer to the bytes, valid until `bffi_types_free` |
| `bffi_buffer_length`     | `(h: u64) -> u64`       | byte length |
| `bffi_types_free`        | `(h: u64) -> u32`       | `ErrorCode` value: `0` = Ok, `4` = InvalidHandle |

The optional export `bffi_buffer_copy_release_v1(h: u64, destination:
*mut u8, capacity: u64) -> u32` is emitted by both runtime macro forms.
Request it before opening the library using `{ bufferCopyRelease: true }`.
The reader first queries length, validates it against the caller's limit
and prepares a JS-owned destination. JS releases the handle if preparation
fails. Once the copy call begins, native code owns any valid transient
buffer handle and releases it on all return paths. The caller must provide
a live writable range of at least `capacity` bytes, with exclusive access
and no overlap with the source during the synchronous call. A zero-length
payload permits null and still consumes the handle.

Invalid or foreign handles return `InvalidHandle` (4) without consuming
another entry. For a valid handle, insufficient capacity returns
`BufferTooSmall` (10) and a null destination for nonempty bytes that fit
returns `NullPointer` (9). These failures write no payload. JS drains the
ordinary status error channel and does not retry or release after the call
begins, including when the FFI outcome is unknown. The export is outside
the manifest's user functions. Existing binaries use the default pointer
transport and report a missing symbol when explicitly opted in.

Pointer lifetime: read synchronously, then free. The
`bffi_error_message_ptr` / `bffi_error_cause_ptr` / `bffi_buffer`
pointers are valid until their owning handle is released. Stale
handles are detected on the Rust side (generations); raw pointers are
not revalidated.

## 6. Status code table

| Code | ErrorCode          | JS constructor | Raised when |
| ---- | ------------------ | -------------- | ----------- |
| 0    | `Ok`               | -              | success     |
| 1    | `Error`            | Error          | unspecified failure |
| 2    | `Panic`            | Error          | caught panic (release path) |
| 3    | `NullHandle`       | Error          | null handle passed |
| 4    | `InvalidHandle`    | Error          | stale / foreign / unknown handle |
| 5    | `TableFull`        | Error          | handle table exhausted |
| 6    | `InvalidTag`       | Error          | unknown type tag |
| 7    | `InvalidUtf8`      | TypeError      | cstring parameter is not UTF-8 |
| 8    | `NumberOutOfRange` | RangeError     | number out of target range |
| 9    | `NullPointer`      | TypeError      | null out-parameter |
| 10   | `BufferTooSmall`   | RangeError     | caller buffer too small |
| 11   | `InvalidArgument`  | TypeError      | argument contract violated |
| 12   | `WrongThread`      | Error          | call from a non-JS thread that could not be marshalled |
| 13   | `DomainError`      | Error          | `Err` from a `Result<T, E>` return |
| 15   | `Timeout`          | Error          | a bounded cross-thread wait (`invoke_wait`) expired before the JS thread delivered |
| 16   | `ReentrantCall`    | Error          | re-entrant `invoke_wait` - the calling thread is already waiting inside one; fails fast instead of expiring |
| 0x1000-0xFFFF | (user codes, from a `#[derive(BffiError)]` conversion) | Error | typed domain error; replaces the framework `13` in the ABI return |

## 7. Type tag ranges

See the table in `crates/bffi/src/core/handle.rs` (`TypeTag` docs).
Today: `0x0100-0x01FF` bffi-object, `0x0200-0x02FF` bffi-callback,
`0x0300-0x03FF` bffi-class (reserved), `0x0400-0x04FF` bffi-build
(runtime tables: `0x0400` drained errors, `0x0401` transient buffers),
`0x8000-0xFFFF` user modules.

## 8. Non-goals (bun:ffi limitations)

- cstring **returns** (a Rust `&str`/`String` cannot be returned as a
  pointer into Rust memory the JS side would free differently);
  strings travel as buffer handles instead.
- Structures by value (parameters or returns).
- Owned buffers as parameters (`String`, `Vec<u8>`, `CopiedBuf`):
  only the borrowed `&[u8]` view (§3) crosses as a parameter.

## 9. Callback ABI exports (generated by `bffi_callback_abi!()`)

The generic callback exports (`bffi-callback`, expanded in the user
crate next to `bffi_runtime_abi!()`) give the JS side access to BOTH
callback directions without hand-written per-callback shims.
Signatures and arguments are encoded in the framework-wide wire codec
(`bffi_types::wire`; `Unit`=0, `I32`=1, `I64`=2, `F64`=3, `Bool`=4,
`Str`=5, `Bytes`=6, `U64`=10; tag `9` (`Wire`) appears ONLY in
signature bytes, declaring "any record or sequence" - composite
values themselves travel as their real `TAG_RECORD`/`TAG_SEQ`
records; a signature is the return tag byte followed by
one parameter tag byte each; arguments are concatenated
`[tag][payload]` records, an empty list is the empty slice).

| Symbol | Signature | Returns |
| ------------------------ | ------------------------------------------------------------ | ------------------------- |
| `bffi_callback_set_thread` | `() -> ErrorCode` | registers the calling thread as a JS thread (multi-isolate: every Worker registers its own; idempotent) |
| `bffi_callback_unset_thread` | `() -> ErrorCode` | deregisters the calling thread; idempotent; a Worker calls this before exiting so targeted deliveries fail fast afterwards |
| `bffi_callback_bind` | `(sig_ret: u8, sig_params_ptr: *const u8, sig_params_len: u64, js_ptr: u64, __ret: *mut u64) -> ErrorCode` | stores the opaque JSCallback pointer WITH the calling thread's id (nonzero pointer requires registration); `__ret` receives the fresh handle |
| `bffi_callback_invoke` | `(handle: u64, args_ptr: *const u8, args_len: u64, __ret: *mut u64) -> ErrorCode` | invokes the native body; `__ret` receives the transient-buffer handle of the encoded result record |
| `bffi_callback_revoke` | `(handle: u64) -> u32` | `ErrorCode` value: `0` = Ok, `4` = InvalidHandle (second revoke) |

Failure mapping: malformed signature/argument bytes ->
`InvalidArgument` (11) with a stored message; signature mismatch of a
registered body -> `InvalidArgument` (11, the `SignatureMismatch`
message); dead handles -> `InvalidHandle` (4); wrong-thread invoke ->
`WrongThread` (12). The result buffer follows the §5 lifetime
contract. The shared reader uses the transport selected for its library.

### 9.1 `invoke_wait` - marshal-and-wait from any native thread (Rust API, not an ABI export)

`bffi::callback::invoke_wait(handle, args, timeout)` is the
cross-thread counterpart of `bffi_callback_invoke` for native
callers (a GUI worker thread, for example). It dispatches by handle
kind and accepts handles from BOTH callback tables:

- **Native handles** (`bffi::register`, tag `0x0200`): on a
  registered JS thread (or in an unbound process) it performs the
  ordinary synchronous invoke; from any other thread it queues an
  event-loop job that runs that same invoke on a JS thread
  (untargeted: native bodies are isolate-independent Rust code).
- **JS-bound handles** (`bffi_callback_bind`, tag `0x0201`): the
  marshal job converts the `Value` arguments to the declared C
  types and CALLS the bound `bun:ffi` JSCallback pointer directly,
  on the OWNING JS thread - the isolate that performed the bind
  (the entry records its thread id), where that call is
  synchronous. TARGETED delivery: the job is queued on the owner's
  slot queue and never crosses an isolate boundary; a call attempt
  from a different registered isolate is rejected with
  `WrongThread` before touching the trampoline. The C matrix per
  wire tag: `I32` -> `i32`, `I64` -> `i64`, `U64` -> `u64` (the
  exact unsigned carrier; a non-negative `I64` argument converts at
  the same width), `F64` -> `f64`,
  `Bool` -> `u8` (bun:ffi's `bool` spelling), `Str` -> `cstring`
  (NUL-terminated UTF-8, the framework boundary-string convention);
  returns wrap back: `I32`/`I64`/`U64`/`F64` as-is, `Bool` from the
  `u8`, `Str` from the `cstring` (copied out immediately - the
  returned pointer is call-scoped), `Unit` (the `void` return) as
  `Value::Unit`. v1 limits: at
  most two parameters; a `Bytes` or `Wire` parameter or return
  cannot cross the raw C call and fails
  fast with `CallbackError::UnsupportedSignature` (status `11`) -
  never with a timeout (they ride the buffered channels instead:
  `bffi_callback_invoke`, async results). The signature check runs
  on the CALLING thread first
  (a mismatch fails fast, nothing queued); the job re-validates the
  lookup, so a revocation during the wait crosses the slot as
  `InvalidHandle`, and a null bound pointer surfaces as status `9`
  (`NullPointer`).

A nonzero JS pointer and its ABI are the caller's responsibility: Rust
`bind_js_callback` and the raw-pointer C exports are unsafe Rust
functions (identical C ABI). Revocation prevents new deliveries, but is
not an in-flight call barrier. Keep the pointer alive until existing calls
return. The JS wrapper defers closure if a callback revokes itself and
its disposal is idempotent. Nonempty null input buffers are rejected.

In both tables the job parks the caller on a shared `Mutex` +
`Condvar` slot until the outcome - the value or the full
`CallbackError` - crosses back unchanged. The existing
`bffi_callback_invoke` keeps its JS-thread-only contract unchanged.

Multi-isolate contract (Bun 1.4 workers are threads of one process):

- every JS isolate registers its own thread
  (`bffi_callback_set_thread`) - there is no single "first binder
  wins" binding anymore;
- `ensure_js_thread` admits ANY registered isolate for
  isolate-independent native bodies; a JS-BOUND entry is callable
  only on its owning isolate;
- the explicit `bffi_callback_unset_thread` retires the calling
  isolate's slot queue (a Worker calls it before exiting); without
  it, a TERMINATED worker never runs TLS destructors on Windows and
  targeted deliveries time out until the next natural registration
  sweep;
- targeting an unregistered thread id fails immediately
  (`NotRunning` -> `LoopStopped`).

Timing contract: an expired `timeout` returns the dedicated status
`15` (`Timeout`) without touching loop or registry state - a late
job stores its outcome into the abandoned slot (ignore-after-timeout)
and a following `invoke_wait` is unaffected. A loop stopped before
the job is queued fails immediately with status `1` (`LoopStopped`
domain error). Deadlock contract: the JS side MUST keep draining the
loop (`pump`/`run`) while a native thread waits; a re-entrant wait
(the JS thread itself inside a native call that waits for JS) is
forbidden - and DETECTED, not timed out: every `invoke_wait` wait
section is wrapped in a per-thread wait-depth gate, so a NESTED
`invoke_wait` on the same thread fails immediately with status `16`
(`CallbackError::ReentrantWait`) instead of burning the timeout;
restructure so the native work runs off the JS thread.

The user crate expands the generator once:

```text
bffi_callback::bffi_callback_abi!();
```

(the crate depends on `bffi-core`, `bffi-callback`, `bffi-build`,
`bffi-types`).

[`ErrorCode`]: https://github.com/z2net/bffi-rs/blob/main/crates/bffi/src/core
### Task delivery and shutdown

Expand `bffi_async_abi!()` alongside the runtime exports. The JS caller
passes the task handle, two nonzero trampoline addresses and a reserved
out pointer to `bffi_async_attach`. The current JS thread is registered
before delivery. Keep both callbacks live until the one-shot delivery
returns. Close them on a later JS turn. Disposing an API requests
cancellation through `bffi_async_cancel`. Pump the owner loop until all
promises settle before exiting. Rust callers must attach or discard
their task. Old JS wrappers should be regenerated when upgrading.

## 10. Stream ABI exports (generated by `bffi_stream_abi!()`)

A `#[bffi_stream]` export returns a stream handle (`u64`) - the JS
side then drives the stream through three generic exports expanded by

```text
bffi_stream::bffi_stream_abi!();
```

| Symbol | Signature | Returns |
| --- | --- | --- |
| `bffi_stream_next` | `(handle: u64, max: u32, __ret: *mut u64) -> u32` | the `ErrorCode` numeric value; `__ret` receives the chunk's transient-buffer handle - a `TAG_SEQ` payload of up to `max` item records - or `0` when the stream is exhausted |
| `bffi_stream_drop` | `(handle: u64) -> u32` | `0` = released, `4` = unknown/stale handle |
| `bffi_stream_set_wake` | `(handle: u64, wake: u64) -> u32` | legacy registration; same lifetime contract as v2 on new builds |
| `bffi_stream_set_wake_v2` | `(handle: u64, wake: u64) -> u32` | `0` = registered, `4` = unavailable/stale handle; capability indicates revocation-aware delivery |

Pull models run the user iterator on the JS thread during `next`
(it must not block indefinitely). Push producers run on the async
executor and feed a bounded buffer (256 items): `ctx.push(item)`
parks while the buffer is full and the next pull wakes it. An empty
live buffer reports the dedicated status **`14` (Pending)** - not an
error: the JS wrapper waits for the wake and retries. The wake
fires through the event loop when the buffer transitions
empty -> non-empty or the producer completes/fails, so a waiting
pull resumes instantly; a bounded timer covers a wake that fires
between the `Pending` return and the wait registration (a lost
wake-up must not hang the pull). The buffer is shared memory, so
the pull itself is the delivery; the wake only removes the polling
delay. The JS wrapper only registers callbacks with the additive
`bffi_stream_set_wake_v2` capability; older binaries use the bounded
poll-retry contract. The legacy symbol keeps its C signature on
updated binaries.

The wake argument is an unsafe raw pointer to a valid
`extern "C" fn(u64)` trampoline on the registering thread. The caller
must keep it live until the native stream is released, terminal
exhaustion/error observed or the registration replaced; close only
on the owning thread, outside an executing callback. Queued work
checks revocation at execution and never migrates to another
isolate. Terminal observation (`0` or error) and explicit drop
reclaim the generational slot; a subsequent native pull reports
`InvalidHandle`. The JS iterator caches completion and continues
returning `done: true`, including after early return.

Item records follow the shared wire tag table (§ wire: tags 0-11,
including `10` = exact `u64` and `11` = error message). A `Result`
item's `Err` encodes as a tag-11 record and arrives in JavaScript
as an `Error` instance inside the iterator (`T | Error` contract);
a producer `Err` return or a panicking iterator terminates the
stream with the drained last error instead.

## 11. Typed errors (`#[derive(BffiError)]`, B3)

A domain error enum derives `Display`, `std::error::Error` and
`From<Self> for BffiError`. Every variant carries
`#[bffi(code = 0x10XX)]` inside the reserved user range
`0x1000..=0xFFFF` (unique within the enum, E013 otherwise); field
types go through the same matrix as records (E014 on an
unsupported type).

The conversion fixes the three error channels at once:

- **status**: `status_u32()` returns the variant's user code
  (the framework `13 DomainError` is replaced) - the number JS
  reads as `e.code`;
- **variant**: the variant name travels as `e.name` (JS);
- **payload**: the variant's named fields encode as one
  `TAG_RECORD` (wire tag `1`) and arrive as `e.payload` - a
  positional array of decoded field values.

Unit variants carry no payload (`e.payload === undefined`).
The rich envelope (`bffi_error_user_code`/`_variant_*`/
`_payload_*`/`_stack_*` accessors over the drained last error)
is best-effort on the JS side: mocks and older builds without
the symbols keep working, only the rich fields disappear.

`RUST_BACKTRACE`-gated backtraces travel as `e.nativeStack`.
The loader JSON carries the `errors` table (name, docs,
variants with hex codes and payload fields) for typed codegen.

## Native error diagnostics

The JS type `BffiNativeError` extends `Error` structurally. Check the
optional `code`, variant `name`, `payload` and `nativeStack` after narrowing
the caught value. Native status takes priority over an optional user code.
The optional `stage` identifies `async.attach`, `async.reject` or `stream.next`.
Async rejection carries text only in this ABI. Synchronous rich error fields
are read independently when their accessors exist. The JS metadata adds
no required C symbols. Payloads can contain bigint and application data.
Avoid logging them wholesale.

## Optional ABI 2 fast-1

See [profile selection](../../docs/FAST-1.md). The extra prototypes are
`uint32_t bffi_fast1_get(uint64_t owner, uint32_t index, uint64_t self, uint8_t *reply, uint32_t capacity)`
and `uint32_t bffi_fast1_direct_I(uint64_t owner, /* 0–2 sealed scalar arguments */ uint8_t *reply, uint32_t capacity)`.
The exact declarations are part of the operation projection.

The caller supplies exclusive, initialized, nonoverlapping stable storage
aligned to eight bytes. Capacity below 4120 returns 10, above returns 11,
null returns 9, unaligned or wrapping returns 11. A nonzero initial header
also returns 11. No write or admission occurs on these failures. The caller
must establish actual pointer validity. Clear the entire 24-byte header
before each entry and retain storage through final decode and cleanup.

LE fields are bits u64 at 0, kind u32 at 8, length u32 at 12, ticket u64
at 16 and 4096 inline bytes at 24. Unused fields must be zero. Kind commits
last. Status zero requires kind 16 through 27 for unit, bool, i8, i16, i32,
i64, u8, u16, u32, u64, f32 and f64 in order. Extend integers canonically,
use 0 or 1 for bool and zero for unit. Encode f32 exactly widened to binary64
and use 0x7ff8000000000000 for NaN. Preserve signed zero and infinities.

Framework errors use sync.call and codes 1 through 19 except 14. Kind 0
carries status alone. Kind 1 carries a complete BFER v2 of 12–4096 bytes.
Kind 2 carries only an owner-bound ticket of 4097–1048576 bytes. Free a
confirmed ticket on interrupted preparation. Copy-release consumes it on
entry even on null or short output. Never free again after entry. Leave any
ambiguous ticket untouched and quarantine the image.
