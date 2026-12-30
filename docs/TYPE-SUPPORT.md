# Type evidence and negotiated calls

## Full-1 availability

Full-1 defaults to ABI 2, schema 3, wire 3 and E2. Keep `bffi: 1`.
Select legacy explicitly with `abi: 1`. [Fast-1](FAST-1.md) requires a
separate ABI 2 image (schema and wire 4, error version 3). Profiles never
switch automatically. See [results by commit](CI-CD.md#candidate-evidence).
See the [mapped declarations](../packages/bffi/src/loader/full-types.ts)
and [compile-only examples](../packages/bffi/test/testdata/enum-types.ts).
Capabilities apply only to the rows that declare them. Direct calls,
batches and bounded pools are available in full-1 when declared. A ticket
belongs to its owner and image. Keep pumping on the owning JS thread until
`close` returns `closed`. A timeout leaves cleanup outstanding.

| Area | Candidate surface | What to verify |
| --- | --- | --- |
| V1–V5 | Framed values, E2 errors, classes, callbacks and transient copy-release | Native round trips and negative cases |
| V6–V8 | Tasks, streams, per-owner delivery and acknowledged close | Cancellation, backpressure and Worker isolation |
| V9–V10 | Default CLI, loader, renderer, plugin and reference package | Real generation, legacy binary and installed consumers |
| V11 | Fixed arrays, tuples, Map, Set, NonZero and Duration | Rust and Bun boundary agreement |
| V12 | Explicit clone, shared tickets, Weak, borrow and consume | Two owners, conflict and cleanup |
| V13 | once, mut, fn and immediate iter | Reentry, revoke and terminal delivery |
| V14 | Declared direct scalar entry, bounded batch and pool | ABI prototypes, preflight and reset |
| V15 | [Paired comparisons](CI-CD.md#w17-performance) | Balanced pairs and noise limits |

### Exact values

For `HashMap<String, ([u32; 4], NonZeroU32, Duration)>` the generated
shape is a Map with a readonly tuple. This example assumes a full-1 API.

```ts
const count = api.types.nonZeroU32(2);
const elapsed = { secs: 9007199254740993n, nanos: 1 };
const words = new Uint32Array([1, 2, 3, 4]);
if (words.length !== 4) throw new RangeError("expected four words");
const fixed = words as Uint32Array & { readonly length: 4 };
const samples = new Map([["a", [fixed, count, elapsed] as const]]);
const labels = new Set(["red", "green"]);
```

Use bigint for i64/u64 and seconds. Nanoseconds are integers below 10⁹.
Factories reject zero. Fixed numeric arrays check element type and exact
length, even at length zero. Tuples have 1–32 dense positions. Map keys and
Set members are strings, booleans or fixed-width integers (including NonZero).
Canonical order follows encoded bytes. Handles never belong inside values.

### Calls and costs

For a module declaring the corresponding rows (these are illustrative
interfaces beyond the small reference package), use:

```ts
const rows = api.batch.checked([[2], [1]]);
for (const row of rows) {
  if (row.ok) console.log(row.value);
  else console.error(row.error);
}
using decoder = api.pools.Decoder.acquire();
const draft = api.Draft();
const bytes = draft.finish(); // consuming box receiver
for (const item of api.iter()) console.log(item);
for await (const item of api.push()) console.log(item);
```

- Direct uses an extra native symbol and declaration per eligible free,
  infallible sync call with 0–2 bool/i32/u32/i64/u64 arguments and such a
  result or unit. Success avoids an application frame and buffer ticket.
  Framed access remains for comparison. Never retry after entry.
- Batch groups 1–32 independent calls to one declared scalar/NonZero
  operation. Budget the complete input (1 MiB) and output (34 MiB).
  One dispatch still has framing, buffer controls and ordered decoding.
  Invalid input rejects the whole batch before execution. A normal Err
  allows later rows. Panic skips the remainder. There is no rollback.
- A pool hides the constructor of a local, read-only sync class with a
  zero-argument factory. Each lease gets a fresh generation. Return pays
  reset cost and may retain idle memory. Reserve a proved per-object bound
  within capacity (1–1024) and the 64 MiB owner budget. Discard on failed
  reset. Exhaustion fails before the body. Never retry an uncertain return.

See [ownership examples](SESSION-LIFECYCLE.md) for receiver and handoff rules.

## Earlier profiles

This experimental extension is opt-in at both ends. A library emits **one**
v2 aggregation alongside its ordinary v1 buffer ABI. The source of the
slots and logical types is the Rust function classified by the macro.

| Surface | Evidence | Boundary |
| --- | --- | --- |
| v1 | [Validation matrix](WIRE-VALIDATION.md), `crates/bffi-macros/tests/ui` | Existing generated API. Nested TS numbers lose width and bigint loses sign. |
| experimental-static-1 | [Static profile](SCHEMA-V2.md) | Descriptor and comparison only. No load. |
| bounded-1, original | [Runtime and owner](RUNTIME-V2.md) | Fixed u64 to u32, one typed error family, sync/task/ready pull. Unchanged bytes and loader selection. |
| bounded-1, typed sync | [Producer](../packages/bffi/test/testdata/runtime-v2/src/typed.rs) and [Bun tests](../packages/bffi/test/typed-v2.test.ts) | Infallible application signatures, framework E1 failures, optional owner-v1 admission. The native metadata stays byte-stable when regenerating TypeScript. |
| bounded-1, mixed typed | [Mixed fixture](../packages/bffi/test/mixed-v2.test.ts) | Sync, async task and ready pull in one aggregation. Explicit application families, positional E1 payload, optional owner-v1. No class or callback in this fixture. |
| bounded-1, owner push | [Stream fixture](../packages/bffi/test/streams-v2.test.ts) | Explicit push and batched pull with the same typed items. Any push binding requires owner-v1 for the aggregation. |
| bounded-1, owner classes | [Counter and callback fixture](../packages/bffi/test/classes-v2.test.ts) | Explicit classes (bit 6), synchronous scalar constructor inputs, read-only scalar getters, shared receiver methods with scalar or unit results and optional typed E1. Requires owner-v1. |
| bounded-1, extended owner classes | [Reader and Filter](../packages/bffi/test/testdata/runtime-v2/src/typed.rs) | Experimental async_owned methods and callback registrations backed by Rust instances. Explicit owner-v1, no JS callback parameter. |
| Existing callback ABI | Same fixture, [callback tests](../packages/bffi/test/callbacks.test.ts) | Registered JS thread, existing signature matrix, bounded structural Wire for native bodies. No callback parameter or capability in typed v2. |

## V1 stability candidate

The explicit v1 loader and legacy generated factory use the same v1 schema validation.
V1 metadata can omit `abiVersion` (defaults to 1), `exportsHash`, and
`records`, `enums` and `errors` tables. Keep optional property shape and
enum payload narrowing in the generated and generic typed surfaces.
See [wire validation](WIRE-VALIDATION.md) and the
[enum type fixture](../packages/bffi/test/testdata/enum-types.ts).
Sync errors can carry a declared payload. Check the stage and available
fields for v1 async rejection and stream errors. E1 belongs to the explicit
experimental v2 profile.

## Capability matrix by channel

Accepted means the listed producer and projection agree in that profile.
The [classifier](../crates/bffi-macros/src/support/classify.rs) and
[evidence projection](../crates/bffi-macros/src/support/evidence.rs)
describe source forms. [UI cases](../crates/bffi-macros/tests/ui) below
are compiler rejections. Compare the [static validator](../packages/bffi/src/codegen/schema-v2.ts)
with the [runtime validator and generated TS](../packages/bffi/src/codegen/runtime-v2.ts)
before attributing any runtime support to a descriptor.

| Channel | Accepted projection | Rejected or unavailable | Evidence |
| --- | --- | --- | --- |
| v1 sync | Scalar slots, strings, bytes, optional inputs, declared values, buffers and Result as a throwing call | Generic functions, nested Option, primitive Option result | generic_fn.rs, param_option_option.rs, return_option_primitive.rs |
| v1 tasks and streams | Promise of one result, AsyncIterableIterator of value or item error | Borrowed async buffers, missing stream item implementation. A v1 async rejection cannot recover typed fields from text | async_zero_copy_param.rs, stream_missing_derive_item.rs, tests/b2_stream.rs |
| v1 class and callback | Shared receiver, getters, explicit release. Registered JS signatures and structural Wire described below | Consuming or mutable self, arbitrary callback signatures | method_self.rs, method_mut_self.rs, callbacks.test.ts |
| Records and enum payload | Named fields and ordered variants, one sequence layer per field, nested values through declarations. v2 uses exact refs. Explicit v1 PairU32 via bffi_impl_wire! projects as its own record | Unknown declarations, unguarded layout cycles, arbitrary generic substitution | [Alias example](../crates/bffi-macros/tests/instantiation.rs), record_field_unsupported_seq_item.rs, enum_variant_unsupported_field.rs |
| Static v2 | Width, sign, resource obligations, task and stream functions, synchronous class descriptors | Native load, inferred error family or async method | [Static schema](SCHEMA-V2.md) |
| Typed sync | Exact scalar, nullable input, UTF-8, bytes and declared composites. Vec<i8> maps to number[], Vec<u8> to Uint8Array | A name without registered evidence, optional scalar return | typed-v2.test.ts, echo fixture |
| Typed task and stream | TaskV2, pull and push, tagged result or typed item, explicit terminal failure | Borrowed task inputs, nullable or sequence stream roots | mixed-v2.test.ts, streams-v2.test.ts |
| Owner class | Constructor, scalar getters and sync methods. async_owned adds Result to TaskV2. callback binds one Rust invoke returning Result | Mutable self, non-Send task, callback without a family, borrowing user buffers | class/typed.rs, typed_class.rs, classes-v2.test.ts |
| Typed errors | Declared family and code scoped to module, positional tuple including declared records, optional immediate cause | Undeclared failures, direct Option or sequence fields, cause graphs, native stack | [E1 producer](../crates/bffi/src/v2/error.rs), mixed-v2.test.ts |

**Unknown** in v1 are nested scalar widths, nested bigint sign, Rust aliases
behind a public type, live handle provenance and original Rust signatures.
**Planned decisions** include stable naming across renames and an explicitly
negotiated stack policy. An inbound JS callback parameter, recursive cause
chain or thread-affine async object needs a separate contract.

For typed values, i64 and u64 require range-checked bigint. Smaller integers
require integral numbers in range. Floating inputs allow infinities and
signed zero. f32 narrows with Math.fround. Tagged floats use little-endian
F64 with canonical quiet NaN, without preserving NaN payload bits. See
[typed-v2.ts](../packages/bffi/src/runtime/typed-v2.ts) and
[codec.rs](../crates/bffi/src/v2/codec.rs). A range error reports code 8
and the parameter path (for example `$.params.key`). Encoding resource
errors use code 18 with a budget reason and path where available.

## Inspect a contract and sample an owner

Use [`bffi inspect --v2`](ABI-INSPECTOR.md#experimental-bounded-1-report)
on the exact emitted JSON. `--typed` requires the typed surface. The static
report describes requirements without opening a library. A trusted probe
can negotiate E1 without exercising any application error or opening an owner.
The optional [registry-v1 companion](RUNTIME-DIAGNOSTICS.md#experimental-registry-v1-companion)
adds no capability bit. Sample live counts on the owning thread before
retirement. A closed owner cannot report outstanding class registrations.
The optional [activity-v1 observation](RUNTIME-DIAGNOSTICS.md#experimental-activity-v1)
reports active native polls and loader-local handler and error counts.
A registered handler is already a class registration. The two counts overlap.
Neither companion changes the negotiated type set or the digest.

Regenerate existing typed bindings with `renderRuntimeV2` to pick up the
updated `load` signature. Inline options such as
`{ lifecycle: "owner-v1", limit: 8, diagnostics: "registry-v1" }` and
the equivalent `as const` variable are both accepted. Diagnostics remain
optional. Classes and push still require an owner. The signature change
does not alter native metadata or the contract digest.

## Try the local fixture

Run from the checkout on Linux. Loading a trusted library executes native
initializers. A digest only verifies contract consistency.

```sh
cargo build --locked --release --features typed --manifest-path packages/bffi/test/testdata/runtime-v2/Cargo.toml --target-dir target/typed
target/typed/release/runtime-v2 > target/typed.json
BFFI_TYPED_E2E=1 bun test packages/bffi/test/typed-v2.test.ts
```

```ts
import { loadRuntimeV2, renderRuntimeV2, inspectRuntimeV2 } from "@z2net/bffi";

const source = await Bun.file("target/typed.json").text();
const library = "target/typed/release/libruntime_v2.so";
console.log(await inspectRuntimeV2("target/typed.json")); // unchecked
using api = loadRuntimeV2(source, library, { typed: true });
console.log(api.functions.add?.(40, 2)); // 42
await Bun.write("target/typed.gen.ts", renderRuntimeV2(source));
const { load } = await import("./target/typed.gen.ts");
using owned = load(library, { lifecycle: "owner-v1", limit: 2 });
console.log(owned.functions.echo([], null, { kind: "Start" }));
```

For managed generic calls pass `{ typed: true, lifecycle: "owner-v1", limit: 2 }`.
Use `await manageSession(api).close({ pump: api.pump, timeoutMs: 500 })`
on the owning isolate when acknowledgement matters. Check for `"closed"`
and follow the [retry rules](RUNTIME-V2.md#experimental-owner-v1).
The `using` example above requests disposal only.

## Mixed typed calls

```sh
cargo build --locked --release --features mixed --manifest-path packages/bffi/test/testdata/runtime-v2/Cargo.toml --target-dir target/mixed
target/mixed/release/runtime-v2 > target/mixed.json
BFFI_MIXED_E2E=1 bun test packages/bffi/test/mixed-v2.test.ts
```

Use the same loader options as above with the mixed manifest and library.
To emit task and pull controls, put `delivery = true,` first in
`bffi_typed_v2!`. List every binding once. Capabilities follow the modes
present in the canonical projection (async for tasks, stream and wake-revoke
for pull). The probe checks a digest, which does not authenticate code.

| Rust declaration | Success and ownership | E1 binding |
| --- | --- | --- |
| `#[bffi_sync_v2]` with `Result<T,E>` | Ordinary typed sync slots | Throws E in sync.call |
| `#[bffi_task_v2]` on `async fn ... -> Result<T,E>` | Scalar inputs, owned String and Vec<u8> copied before return. TaskV2<T> keeps cancel and needs pumping. One tagged result. | Rejects E in async.reject. Admission errors occur at async.attach. |
| `#[bffi_pull_v2]` returning `impl Iterator<Item=Result<Result<T,I>,P>> + Send` | Owned iterator, up to 1024 tagged scalars, bytes, strings or named items per chunk. No nullable, unit or sequence root. | Yields I as stream.item and continues. Rejects P once as stream.producer and retires the iterator. |

A task uses the existing owned async parameter classifier and typed
result codec. The fixture proves text and optional byte results. A
pull iterator must be Send and static. Dropping it releases its handle.
Owner admission, completion tickets, cancellation and close use the
[existing rules](RUNTIME-V2.md). A stream item that cannot fit E1 ends
the stream with a resource failure at stream.next.

Derive `BffiErrorV2` with `#[bffi_family("read.v1")]` and explicit
`#[bffi(code = 4097)]` on each variant (unique per family, 4096–65535).
For fields accepted by legacy BffiStreamItem, the same family attribute
on BffiError also provides the legacy conversion. BffiErrorV2 alone
does not generate that conversion. Register any referenced records or
enums in types. The emitter obtains error declarations from Result,
with one family per failure channel and separate itemFailures for pull.
Direct fields are scalars, UTF-8, bytes or declared typed values.
Nullable fields inside a declared record preserve null versus empty.
Direct option and sequence fields in the error variant are unsupported.
Maximum 256 variants per family and 16 fields per variant.

Use `WithContext { error: Box::new(e), message, cause }` for explicit
text and an optional ImmediateCause with optional name and required
message. Otherwise the variant name supplies the message. The generated
ApplicationError union narrows by errorId and code within moduleId.
Payload is a tuple in declaration order or undefined for a unit variant.
Error text preserves NUL. Storage failure sets detailUnavailable, with
no inferred family. Overflow of the 1 MiB E1 budget gives code 18.
Unknown families fail validation. No implicit Display conversion,
native stack or recursive cause graph is provided.

## Batched pull and bounded push

```sh
cargo build --locked --release --manifest-path packages/bffi/test/testdata/runtime-v2/Cargo.toml --features push --target-dir target/push
target/push/release/runtime-v2 > target/push.json
BFFI_PUSH_E2E=1 bun test packages/bffi/test/streams-v2.test.ts
```

Use `#[bffi_push_v2]` in place of `#[bffi_pull_v2]` on a factory returning
`impl Iterator<Item = Result<Result<T, I>, P>> + Send`. Register the
binding in the same `delivery = true` aggregation. The factory runs on
the caller, so keep it short. Push drives the owned iterator independently
on the existing executor. Iterator and items must be Send and static.
Keep each step cooperative. An in-progress step cannot be interrupted.
There is one producer per stream, with no external sender API.

The canonical stream row binds `bffi_owner1_call_push_<name>` directly.
Both loaders require owner-v1 and verify the existing stream, wake-revoke,
typed-wire, error-frame and bounded capabilities, symbols and digest.
There is no new capability number or fallback. The older fixed profile
keeps one item per request. Existing typed pull binaries may return
one item even when asked for more.

```ts
import { loadRuntimeV2, manageSession, pumpUntil } from "@z2net/bffi";
const source = await Bun.file("target/push.json").text();
const api = loadRuntimeV2(source, "target/push/release/libruntime_v2.so",
  { typed: true, lifecycle: "owner-v1", limit: 8 });
const session = manageSession(api);
try {
  const stream = api.functions.events!(1050) as AsyncIterableIterator<string | Error>;
  console.log(await pumpUntil(stream.next(), api.pump));
  await stream.return?.();
} finally {
  console.log(await session.close({ pump: api.pump, timeoutMs: 2000 }));
}
```

Generated `load(library, { lifecycle: "owner-v1", limit: 8 })` selects
the same implementation. Keep pumping the specific owner until delivery
or acknowledgement. Status 14 arms one revocable wake. Readiness is
checked during registration too. A per-owner FIFO carries handles only.
Pump dispatches at most 16 stream wakes within its 32-job allowance.
JS retries after native dispatch returns. No background timer drives it.
At most 256 JS next requests can wait per iterator. Excess rejects with
code 5. Return resolves waiters as done and revokes the wake. A producer
credit survives cancellation until the worker stops using the operation.
Retry pending close as documented in [owner-v1](RUNTIME-V2.md).

Each chunk uses one SEQ with count 1–1024, then kind byte, LE u32 length
and exact value or E1 per item. The entire chunk is checked before the
first yield. The 64 MiB and node limits include framing and the outer
container. A pull can retain one lookahead item for the next chunk.
Accepted values drain before EOF or one terminal rejection. Item errors
remain values. Early return discards any prefetched tail.

The native push queue allows 256 entries and 64 MiB of serialized data
including item framing per stream. The producer measures a success value
before reserving bytes, then writes under that bound. For an E1 item it
reserves the full 1 MiB allowance plus framing and returns unused capacity.
A parked producer can retain one unencoded application value. The terminal
outcome is separate. These are logical queue limits. Chunks, application
allocations, JS objects and other streams consume additional memory.

## Owner-local classes and callbacks

The [class fixture](../packages/bffi/test/testdata/runtime-v2/src/typed.rs) uses
`#[bffi_class_v2(tag = 0x0142)]`, `#[bffi_impl_v2]` and the existing constructor
marker. Keep the two opt-in attributes together. The struct parser still
validates a literal tag in the object range. It reserves no v1 registry slot.
Aggregate with `bffi_typed_v2!(delivery = true, …, functions = […], types = […], classes = [Counter])`.
These class macros emit owner shims only. Use separate v1 bindings for legacy clients.

```sh
cargo build --locked --release --features classes --manifest-path packages/bffi/test/testdata/runtime-v2/Cargo.toml --target-dir target/classes
BFFI_CLASSES_E2E=1 bun test packages/bffi/test/classes-v2.test.ts
```

```ts
// Generated load. Generic loadRuntimeV2 also requires typed: true.
using api = load(library, { lifecycle: "owner-v1", limit: 8 });
using instance = new api.classes.counter(7);
instance.doubled();   // 14
instance.checked(1n); // 8n
```

The class ID and name use the source snake case. Member IDs are local to
that class. Changes to these names affect the contract digest. The probe
checks the existing bounded profile, required capabilities and digest.
Owner symbols have a leading owner generation, then a borrowed instance
ticket for methods and getters, then explicit arguments. The constructor
returns an owned instance ticket through its handle slot. Release consumes
the ticket. All operations return status with the E1 error slot last.
The supported arguments are up to 16 non-optional scalars. Methods require
`&self`. A fallible method must declare `Result<T, Family>`. Unsupported
forms for the plain impl include mutable receivers, async methods and borrowed results.

The loader binds each instance to its own session and class. Rust checks
thread-local membership, owner generation and Rust type. A method holds a
strong reference during the call. Admission ends on return. The instance
itself remains caller-owned. Closing the API stops new calls and leaves
release available. Call `release()` or use `using` on the creating thread.
Repeated JS release does nothing. No GC release, cross-thread transfer,
automatic unload or owner-wide resource quota is provided.

### Experimental async methods and native callables

```sh
cargo build --locked --release --features extended --manifest-path packages/bffi/test/testdata/runtime-v2/Cargo.toml --target-dir target/extended
BFFI_EXTENDED_E2E=1 bun test packages/bffi/test/classes-v2.test.ts
```

With the generated module loaded using `{ lifecycle: "owner-v1", limit: 8 }`
and `pumpUntil` imported from `@z2net/bffi`:

```ts
const reader = new api.classes.reader(42);
const result = reader.fetch(0n); // TaskV2<number>
reader.release();
const value = await pumpUntil(result, api.pump);
using filter = new api.classes.filter(2);
const accept = filter.invoke; // (key: bigint, value: number) => boolean
const selected = [1, 2, 3].filter(n => accept(0n, n));
filter.revoke();
```

Both forms require delivery and classes in the typed aggregation. Digest
and exact owner symbols select these experimental bindings. The async
method adds the async capability and uses `bffi_owner1_task_<class>_<method>`.
The callable uses `bffi_owner1_bind_<class>` as its constructor. The
existing capability bits alone never enable these roles. Older readers
reject the new signatures. The static-only profile stays unchanged.

- `#[bffi_impl_v2(async_owned)]` requires at least one async method,
  `&self`, copied scalar inputs, `Result<scalar, Family>`, a Send future
  and a Send + Sync + 'static object. Ticket lookup runs on the owner
  thread. The admitted task owns an Arc until completion or future drop.
  Final destruction may run on the executor. Release stops new calls
  immediately. Use task.cancel() to request cancellation separately.
  Close uses the same cancellation and retirement rules as free tasks.
  Admission fails at async.attach, user errors reject at async.reject.
- `#[bffi_impl_v2(callback)]` registers a local Rust callable with private
  state and one synchronous `invoke(&self, ...) -> Result<T, Family>`
  where T is scalar or unit. The bound handler keeps its registration.
  It accepts up to 16 checked scalars and throws E1 at sync.call.
  revoke(), release(), disposal and owner close retire that ticket once.
  A detached handler then rejects use. Registrations count as class
  instances. No JS address, cross-isolate call or new Wire tag is involved.
  Both forms use the same E1 limit including the immediate cause and
  payload. Caller-owned regular instances still require explicit release.

### Legacy JS callback channel

Callbacks keep the existing registration and wire tags. Register the thread
with `setJsThread` before binding, revoke handles before `unsetJsThread` and
keep the isolate alive through retirement. Self-revocation closes the JS
trampoline after return. Pending jobs recheck the native slot. The pointer
call matrix is unchanged. For `invokeCallback`, the concatenated argument
list and the single result each have a separate structural budget of 64 MiB,
64 active containers, 1,048,576 nodes and 262,144 children per container or
arguments per list. Smaller configured decoder limits still apply.
Trailing result data, invalid composites and over-budget calls now fail
instead of returning a partial value. This tightens validation of the
legacy callback boundary. A generic Wire payload has no type descriptor.
No E1 or typed callback capability is negotiated for this channel.

## Contract

- Use `#[bffi_sync_v2("sum.v1")]` on a plain function such as
  `fn add(a: u32, b: u32) -> u32`. Omission defaults the stable ID to
  the public name. Supply `bffi_typed_add::BINDING` to
  `bffi_typed_v2!`. Pair BffiRecord/BffiEnum with BffiTyped. Register
  every referenced type explicitly, e.g. `types = [Sample => "sample.v1"]`.
  Keep (moduleId, kind, id) stable on rename. Function and type names
  are separate from IDs. Fields, parameters and variants currently use
  their public name as ID. A rename there changes identity.
- Required capabilities are typed-wire, bounded and error-frame. The
  existing BFF2 probe must agree on all versions, mask and exact canonical
  contract hash. Except for owner-only push, typed functions use `bffi_v2_<mode>_<name>` with mode
  sync, task or stream. Owned calls additionally require
  `bffi_owner1_call_<mode>_<name>` and owner controls. No extra bit,
  global mode or retry. A different set of signatures changes the hash.
  The generic API requires `typed: true`. Generated load selects it
  from the validated artifact. Generated Types is keyed by public name.
- Up to 16 parameters per function. Direct integer widths through 32 bits
  use number, i64/u64 use bigint, floats use number, bool uses boolean,
  () gives void with no result slot. Optional scalars are input-only.
  C strings borrow valid UTF-8 without internal NUL. Byte views borrow
  ptr/length. Nullable views use a presence flag to distinguish null
  from zero bytes. String and Vec<u8> results are copied and freed,
  including non-null empty results. A zero nullable result handle is null.
- Named records, enum variants and sequences use the existing positional
  shapes with descriptor-selected LE tags. String enums use STR, mixed
  enums always start their record with the variant name. Vec<u8> is bytes.
  Option uses UNIT for absence inside a record. Sequence indirection
  permits recursive records. The fixture exercises i8[], optional u16,
  an enum carrying Sample and u64, nested i16/u16, optional f32[], byte
  arrays and recursive children. It does not establish arbitrary generic
  alias, custom codec or arbitrary Rust type support.
- Each direction has 64 MiB variable data, 64 active containers,
  1,048,576 nodes and 262,144 children per container. E1 stays at 1 MiB.
  Resource failures use code 18 with reason/path and limit. Long native
  paths over 3800 bytes reduce to the direction root for emergency E1.
  Application allocations and process-wide memory are separate. Metadata
  uses the existing 8 MiB, depth 64, 262,144 structural delimiter guard
  and additionally caps this subset at 1024 calls, 1024 declarations,
  1024 fields plus variants per type and 8192 total entries including
  parameters. Graph validation and canonical verification precede dlopen.
