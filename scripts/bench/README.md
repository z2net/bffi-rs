# JS boundary benchmark

This microbenchmark covers legacy ABI 1 only. It cannot establish
[W17 GP](../../docs/CI-CD.md#w17-performance). It compares two loaders of the reference cdylib (`bffi-native`) on
`add(1, 2)`:

- **specialized** - the generated module
  `crates/bffi-native/.bffi/api.gen.ts` (`createApiFromJson`: hoisted
  symbols, preallocated out slots, inline argument handling);
- **generic** - `createApi` from `@z2net/bffi` over the same
  `moduleJson`.

Each loader gets 50k warmup calls, then N measured calls; the table
prints total ms, M calls/s and the ratio against the specialized
loader.

## Run

```sh
bun run build:native            # the cdylib under test
bun run bench                      # default: target/release/<platform name>
bun run bench path/to/cdylib       # explicit cdylib path
bun run bench path/to/cdylib 2000000  # explicit call count (default 1M)
```

The default path is `target/release/bffi_native.dll` on Windows,
`libbffi_native.dylib` on macOS and `libbffi_native.so` on Linux.
