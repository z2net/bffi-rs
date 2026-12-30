# Mixed standalone lab for Bun 1.5.0

This opt-in Linux x64 experiment uses the [build plugin](BUN-PLUGIN.md)
and the repository's mixed Rust fixture. It exercises sidecars and the opt-in embedded facade.
Use a trusted checkout, Rust 1.98.0, Bash, GNU coreutils and a private,
executable local filesystem under /tmp. Respect host policy. If execution
or mapping is prohibited there, skip the lab.

```sh
bun install --frozen-lockfile
bash packages/bffi/test/testdata/standalone/run.sh
```

The script packs this checkout, installs the local tarball offline in a
fresh project and copies the locked Bun type dependencies from the
repository's isolated install. Cargo needs its usual dependencies.
Each plugin build uses the reported surface.d.ts in bun check. The script
compares the emitted or installed .so with the snapshot SHA256. It moves each application
to its own directory, renames the source tree and runs from an empty cwd.
It retains the private working tree for inspection, including the executables.

## Sidecar delivery

Use assetBase "module" for JS. For a standalone executable select
"executable" during Bun.build, then compile the generated ESM with
`bun build --compile main.js --outfile=app` or add `--aot` for experimental
ahead-of-time compilation. Only the latter selects AOT. Ship app and the
emitted host library together under their original relative names.
The intermediate executable-mode JS expects process.execPath to be app.

Install each release in its own trusted directory. Verify the release
and file digests against a trusted manifest before launch. Preserve the
pair through all readers, workers and processes. Switch releases by
starting the new pair separately. Retire the old directory only after
all its consumers have exited. The loader's ABI and exportsHash checks
test compatibility. Distribution authenticity belongs to the installer.
A missing sidecar must fail at load. Never search cwd for a substitute.

Each mode prints the same two lines and exits normally.

```text
main 24 42 42 42 1 true 1,2,3 42
worker 25 42 42 43 1 true 1,2,3 42
```

Columns are sync, record with bigint, nullable argument, callback,
first stream value, done after early return, complete stream and async
answer via pumpUntil. The main isolate releases its registrations and
library wrappers before starting a Worker on the same entry URL.
The Worker independently opens and binds, then posts only a string after
disposal. Distinct seeds check callback ownership. No terminate or
process.exit is needed. This checks sequential lifetimes, not concurrent
native access or separate on-disk Worker entrypoints.

## Versioned embedded AOT

The lab uses the [offline installation contract](BUN-PLUGIN.md#opt-in-embedded-aot-for-a-trusted-local-project).
The same plugin generates declarations and a base64 import for a specific
trusted Rust snapshot. No extra native asset appears in the JS output.
The test compiles two executables with --compile --aot, changing the Rust
sync result by one between builds. Both move into the same private 0700
directory before installation.

A normal launch before install fails and creates no generation. The lab
installs each generation explicitly, checks distinct IDs and file hashes,
and checks duplicate install refusal. It checks retirement on a changed
copy without loading that copy, restores the verified original, and runs
two simultaneous processes with their own Workers. The updated app prints
25 and 26 in the sync column. Retirement with another receipt or an extra
file fails. After all readers exit, removing the old generation leaves
the new app usable. The lab then retires the new generation separately.

The script leaves its own temporary root for inspection. Keep it private.
Do not use it for unrelated inputs or share receipts. Review any partial
installation offline before cleanup. Native mapping still requires files
on a compatible host filesystem for the full lifetime of all readers.

No BE AOT, Windows, macOS, ARM64, cross-target or GPU claims are made.
