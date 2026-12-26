# Working on bffi-rs

[Русский](docs/i18n/ru/AGENTS.md) · [简体中文](docs/i18n/zh-CN/AGENTS.md)

bffi is an experimental Bun-only Rust binding framework. Keep Node-API,
Node.js and Deno compatibility layers out of the project. Read the
[design](docs/DESIGN.md) before changing module boundaries or public behavior.
Discuss uncertain architecture in a draft PR. Keep each diff focused.

## Start at the repository root

- Use Rust 1.98.0 via rustup and Bun 1.5.0. Changing pins requires an
  explicit decision and matching CI updates. Bun 1.5.x is bffi's LTS line.
  Preserve the 1.4.2 runtime floor and best-effort 1.4.2–1.4.5 fallbacks.
  Avoid legacy-only dependencies or a second implementation.
- Run `bun install --frozen-lockfile`. Hooks are optional locally.
- Use `bun run check` for quick feedback, `bun run fmt` to format and
  `bun run ci` before review. See the [command table](docs/CONTRIBUTING.md#useful-commands).
- Use `bun test ./path/to/file.test.ts` to focus on JS. `bun run test`
  includes the Rust workspace. Native suites require `bun run test:native`.

## Follow the dependency direction

- In `crates/bffi`, build from core, types and errors toward objects,
  callbacks, async and streams. Preserve feature gates and the public facade.
  Register any new `bffi-*` crate in the workspace.
- Keep shared macro logic in `crates/bffi-macros/src/support`. Report a
  diagnostic at the offending span and cover it with a compile-fail case.
- `crates/bffi-native` is the reference cdylib. The Rust descriptors
  drive loader JSON and TypeScript. Preserve deterministic output.
- `packages/bffi` owns validation, generation, loading and the pipeline.
  Keep `packages/bffi-cli` thin. Use the shared validator before consuming
  JSON. Keep static inspection free of builds and native calls.

## Protect the boundary

Follow the [calling convention](crates/bffi/CALLING-CONVENTION.md).

- Keep C exports thin. Use the existing panic boundary. Release builds
  catch unwinds and surface JS errors. Debug panics can abort the host.
- Use ABI scalars, status codes and the declared out slots. Never pass
  Rust references or complex layouts across the ABI. Validate lengths,
  nullability and UTF-8 before accessing foreign memory.
- Copy by default. Only opt into `bffi::unsafe_zero_copy` with a documented
  lifetime. Document unsafe preconditions and propagate fallible operations.
- Use type-tagged generational u64 handles. Reject stale IDs. Pair each
  allocation with one owner and one release, including error paths.
- Deliver callbacks on the owning JS thread. Preserve revocation and
  cancellation ordering. Keep trampolines alive until delivery finishes.
- In TypeScript, narrow unknown data, use bigint for 64-bit integers and
  release native resources with `using` or `finally`. Preserve typed errors.
  Follow workspace aliases, strict checking and the Bun lint rules.

## Match verification to risk

- For Rust, run `bun run clippy` and `bun run test:rust`. Exercise feature
  gates with `bun run check:features` and async changes with `bun run test:tokio`.
- For ABI or generator changes, use `bun run build`. Compare the rendered
  target/reference.gen.ts with both tracked copies. Regenerate deliberately,
  review the manifest and run native tests. Never hand-format generated files.
- Cover JS changes with relevant Bun tests. Run `bun run check:library` for
  package exports and `bun run compile:cli` for CLI packaging.
- Check dependency changes with `bun run deny`. Use the isolated
  [fuzz smoke](fuzz/README.md) for codec changes. Report skips and blockers.

## Review and release

- Branch `dev/<kebab-case>` from `dev/main`. Open a focused PR back to
  `dev/main` with linked issues, one approval and green CI. Use Conventional
  Commits and mark breaking changes with `!` or a `BREAKING CHANGE` footer.
- Only the owner opens PRs from `dev/main` to `main` and places annotated
  `v<semver>` release tags on main. Keep the [release gates](docs/CI-CD.md).
- Update the changelog and affected registry READMEs before release. Update
  design and calling conventions when decisions or public behavior change.
  Registries snapshot these files at publication.
- Keep MIT/SPDX notices. Keep secrets, local agent settings, build output
  and temporary reports out of Git. See [contributing](docs/CONTRIBUTING.md).
