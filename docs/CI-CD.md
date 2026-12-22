# CI and release delivery

## Development

Use Bun 1.5.0 and Rust 1.98.0. Runtime compatibility with Bun 1.4.2
is a test target. Do not silently introduce a 1.5-only runtime API.

```sh
bun install --frozen-lockfile
bun run ci
cargo build --locked --release -p bffi-native
```

The unit run skips real native tests. Run each native suite in a separate
process after building the release library above. The scaffold test
creates temporary projects and needs the Cargo dependencies available.

```sh
cargo build --locked --release --manifest-path packages/bffi/test/testdata/async-fixture/Cargo.toml --target-dir target/async-fixture
BFFI_E2E=1 bun test packages/bffi/test/e2e-string-return.test.ts
BFFI_E2E=1 bun test packages/bffi/test/e2e-workers.test.ts
BFFI_E2E=1 bun test packages/bffi/test/e2e-async.test.ts
BFFI_E2E=1 bun test packages/bffi-cli/test/scaffold-e2e.test.ts
python3 .github/scripts/test-ci-plan.py
python3 .github/scripts/check-release.py
```

### Change-aware pull requests

The planner (`.github/scripts/ci-plan.py`) compares the PR head with
its merge base; mainline pushes use the before/after commit. It never
runs a path-filtered workflow that would leave a required check absent.

| Changes | Validation |
| --- | --- |
| Documentation only | Planner, stable gate |
| CLI / JS mock tests | JS lint, typecheck, unit tests |
| Rust tests only | Rust lint/tests and feature checks on Linux |
| Rust source / macros / native ABI | Rust, JS, native E2E on Linux and Windows |
| JS loader/runtime or native fixture / CLI build path | JS + native E2E on Linux and Windows |
| Dependency/config/workflow or unknown paths | Full checks, including dependency policy |
| Code push to main/dev/main; release | Full Linux, Windows, macOS matrix |

Unknown paths or missing git refs fail open to the full plan. The
**CI gate** fails if a selected job fails, is cancelled, or skips.
In branch protection for `dev/main` and `main`, require this stable
check and the review policy in AGENTS.md. Do not require dynamic
matrix job names that are deliberately absent on unrelated changes.

## Release

1. Land feature PRs in `dev/main`, then the owner's PR into `main`.
2. Before release, update Cargo and npm family versions and locks,
   exact internal dependencies, eight platform pins, changelog and
   registry-rendered README files. Create an annotated tag `vX.Y.Z`
   pointing to `main` and publish a corresponding GitHub Release.
3. `release.yml` gates the exact tagged commit against the version
   checks and complete CI, then builds all eight platform npm packages. Only after all uploads
   succeed does publication start with Rust crates in dependency
   order, followed by platform packages,
   then the JS loader, native base, and CLI. Standalone CLI artifacts
   are attached only after the registry stages succeed.
4. Check the release workflow and downstream `bffi-examples` CI (if
   configured). A registry publication can partially complete if the
   network fails; rerun the same tagged workflow to fill missing
   versions rather than changing the released tag.

Configure `CRATES_TOKEN`, `NPM_TOKEN` and optionally
`EXAMPLES_DISPATCH_TOKEN` under repository Actions secrets. Never put
these credentials in files. Manual artifact-only native builds remain
available without publication. No workflow should publish from a PR.

## Declaration smoke check

The JS job runs `bun run check:library` on Bun 1.5.0. It checks the five
public entries, declarations, AOT sources and a shared disposal registry
in a temporary build. Changing `scripts/check-library.ts` alone selects JS.
This step needs no Rust build and has no publication side effects.
`bun run check:aot` is a local CLI compatibility probe.
