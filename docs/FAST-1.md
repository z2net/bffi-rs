# Explicit fast-1 bindings

The default remains full-1. A fast-1 library is a separate ABI 2 image.
Build one aggregate per image. Add `profile = "fast-1",` inside
`bffi::bffi_module!(...)` and regenerate the descriptor with that same
aggregate's `module_def::emit`. A new project can use `bffi init --profile fast-1`.
Keep `"bffi": 1` in the project JSON and set `"profile": "fast-1"`.
This implies ABI 2. Explicit ABI 1 keeps legacy JSON and cannot have a profile.

Build, codegen, check, doctor, inspect and pack accept `--profile fast-1`.
Pass the same profile to the pipeline or plugin registration. An alias that
specifies either ABI or profile replaces the plugin default pair. Keep
artifacts separated by target, profile and contract digest. Use the matching
platform integrity manifest and `resolvePlatformBinary` with that profile.
Keep the original pair for rollback.

```ts
import { generate, inspectContract, load, manageSession } from "@z2net/bffi"
const options = { abi: 2, profile: "fast-1" } as const
const source = await Bun.file(descriptorPath).text()
await Bun.write("fast.gen.ts", generate(source, options))
const report = await inspectContract(descriptorPath, { ...options, library })
const dynamic = load(source, library, options)
// Narrow dynamic members before invoking them.
```

The example above opens an owner. Close it before switching clients.
For a module with the sample add and Scalar exports, a generated client
uses the same plan and has statically typed members.

```ts
import { load } from "./fast.gen.ts"
import { manageSession } from "@z2net/bffi"
const api = load(library, { required: ["scalar-get", "caller-e2"] })
const session = manageSession(api)
try {
  session.run(a => {
    using s = a.Scalar(2)
    if (a.add(20, 22) !== 42 || s.count !== 2) throw new Error("unexpected result")
  })
} finally {
  const state = await session.close({ pump: api.pump, timeoutMs: 500 })
  if (state !== "closed") reportPendingAndKeepAlive(session, api, state)
}
```

The host supplies `reportPendingAndKeepAlive`. Keep the owner and Worker
alive for drain. Revoke pending exports and callbacks, wait for retirement
and JS cleanup, then open the saved full-1 pair in a new session. Never move
tickets between profiles. An ambiguous native entry quarantines the image
and blocks new work. Do not retry, unload, or interpret pending as closed.
A probe checks consistency only. Native initializers can run before rejection.
Use trusted local files and independently verified distribution integrity.

## Contract

The canonical compact JSON has the same closed keys as full-1 with schema
4, ABI 2, wire 4, error 3 and profile fast-1. SHA-256 covers the ASCII
domain `bffi.contract.fast-1`, one zero byte and the canonical body without
contractHash. The 64-byte BFF2 probe uses LE u32 values 2/4/4/3/3, the
exact u64 mask and the 32 raw digest bytes. All base controls remain,
including u64 capacity on buffer_copy_release. Existing framed operations
keep Wire 3 payloads and embedded BFER version 2.

* Bit 24 selects `bffi_fast1_get` for every declared scalar getter. Methods
  with the same shape remain framed. Each read performs fresh lookup and
  a scoped loan, including the usual conflict, poison and pool checks.
* Bit 26 selects `bffi_fast1_direct_I` for every direct free row. The index
  follows sealed order. The direct parameter types stay unchanged, including
  u8 for bool and bigint for 64-bit integers.
* Bit 25 is mandatory when either group exists. An empty profile is invalid.
  No fallback or second open occurs. Both paths reserve a physical buffer
  and compact error capacity before calling user code.

Each active scalar call holds a private 4120-byte reply. Only the primary
lease is cached. One transition delivers a success or a short framework
error. A longer error adds length and copy-release. Success on direct
already used one transition in full-1. This change makes no performance
guarantee and leaves bytes64 and the formal GP decision open.

The local scope is Linux x86_64 GNU with Bun 1.5.0. Rust 1.98.0 is the
development pin. The declared 1.88.0 minimum alone does not establish
support across profiles and targets. No claim covers other runtimes,
other targets, GUI hosts, published packages or distribution readiness.
