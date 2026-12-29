# Contributing to bffi-rs

**0.3.0 is an unpublished candidate for stable release.** Bun 1.5.x is primary
(pin 1.5.0), with best-effort 1.4.x support from 1.4.2. Rust 1.88.0
is the declared source minimum. Linux source and packaged consumer checks
passed on `fb24baf` in [PR CI 52497102260](https://github.com/z2net/bffi-rs/actions/runs/52497102260).
Development pins Rust 1.98.0. Prebuilt users need no Rust toolchain.

## Reference generation

Use the matching Rust emitter and Bun renderer on a trusted checkout.

```sh
bun install --frozen-lockfile --ignore-scripts
cargo build --locked --release -p bffi-native
cargo run --locked --release -p bffi-native --bin emit-json
bun --no-install crates/bffi-native/.bffi/reference.ts write
bun --no-install crates/bffi-native/.bffi/reference.ts check
bun check --no-script -p .github/scripts/tsconfig.json
```

Review and commit both `packages/native/src/bffi.api.json` and
`packages/native/src/api.gen.ts` together after generation succeeds.
The intermediate `crates/bffi-native/.bffi/full.api.json` stays local.
`bun run build` checks shipping bytes and separately renders ABI 1 into
`target/reference.gen.ts`. Preserve the crate's old JSON and TypeScript
goldens. See [CI evidence](CI-CD.md#candidate-evidence).

bffi designates Bun 1.5.x as its LTS line for active development.
Bun 1.5.0 is pinned for development, required CI and releases. Bun 1.4.x
from 1.4.2 is best effort (BE). Keep existing fallbacks without a separate
legacy implementation or dependencies. These labels describe bffi policy
and imply no upstream LTS designation or guarantee for untested versions.

[English](https://github.com/z2net/bffi-rs/blob/main/docs/CONTRIBUTING.md) | [Русский](https://github.com/z2net/bffi-rs/blob/main/docs/i18n/ru/CONTRIBUTING.md) | [简体中文](https://github.com/z2net/bffi-rs/blob/main/docs/i18n/zh-CN/CONTRIBUTING.md)

Thank you for your interest in contributing.

Repository: https://github.com/z2net/bffi-rs
Contact: contact@z2net.com

Please also read:

- [DESIGN.md](https://github.com/z2net/bffi-rs/blob/main/docs/DESIGN.md) - architecture and decisions
- [AGENTS.md](https://github.com/z2net/bffi-rs/blob/main/AGENTS.md) - rules for humans and AI agents
- [CODE_OF_CONDUCT.md](https://github.com/z2net/bffi-rs/blob/main/docs/CODE_OF_CONDUCT.md)

---

## Development setup

### Requirements

- **Rust / Cargo 1.98.0** (pinned)
- **Bun 1.5.0** for development and CI (runtime floor: 1.4.2)
- Git

```bash
# Install / select Rust toolchain
rustup toolchain install 1.98.0

# Clone
git clone https://github.com/z2net/bffi-rs.git
cd bffi-rs

# JS tooling
bun install --frozen-lockfile
```

Read [CI & releases](CI-CD.md) for change-aware checks, the stable required gate and publication order.

### Useful commands

Run these commands at the repository root. Use Bun 1.5.0 for tooling.
`bun run` selects a package script. On Bun 1.5.0, a bare `bun lint`,
`bun check` or `bun fmt` can select a same-named script. These scripts use
`--no-script` to reach the built-ins even when script names overlap.
`bun build` invokes the bundler. `bun run build` builds this repository.

| Command | What runs |
| --- | --- |
| `bun run lefthook install` | Optional local hooks. The commit message hook needs Bash. |
| `bun run lint` / `bun run lint:fix` | Built-in lint using .oxlintrc.json, optionally applying fixes |
| `bun run typecheck` / `bun run check` | Bun project check alone or lint, typecheck and locked Cargo check |
| `bun run fmt` / `bun run fmt:check` | Write or verify authored JS/TS and Rust. JS formatting excludes generated API and declaration files. |
| `bun run fmt:js:check` / `bun run fmt:rust:check` | Check one side only. Remove `:check` to write. |
| `bun run clippy` | Cargo Clippy for all workspace targets with warnings denied |
| `bun test` / `bun run test:js` | Bun discovery or the CI JS selection under packages and scripts/profiling |
| `bun run test` / `bun run test:rust` | Rust debug plus JS, or Cargo workspace tests alone, including trybuild |
| `bun run test:release` / `bun run test:tokio` | Release workspace tests or Tokio Clippy and tests |
| `bun run check:features` | Check 12 isolated feature combinations |
| `bun run ci` | Lint, types, formatting, Clippy and debug Rust + JS tests. Native and OS jobs run separately. |
| `bun run build:workspace` / `bun run build:native` | Debug workspace or locked release reference library |
| `bun run build` | Build native, then `build:api` runs `emit:json` and codegen into target/reference.gen.ts |
| `bun run check:generated` | After build, verify the manifest against Git and compare both committed TS copies |
| `bun run test:native` | Build and check reference output, run `build:async` and isolated [native suites](CI-CD.md) |
| `bun run bffi --help` / `bun run codegen input.json -o api.gen.ts` | Workspace CLI and generator alias |
| `bun run check:library` / `bun run check:aot` | Temporary Bun.build declarations and export checks, or CLI AOT compatibility |
| `bun run compile:cli` | Host CLI under target/compiled. Add `--all` for release targets. |
| `bun run bench --smoke` | After native build, check two loaders. Omit the flag for timings. |
| `bun run check:profile` / `bun run build:profile` | Check or build the detached profile fixture and emit metadata |
| `bun run profile` | Run [local profiling](../scripts/profiling/README.md) after fixture build |
| `bun run profile:compare` | Manual [JIT/AOT comparison](../scripts/profiling/baseline/README.md) on Linux. Restore with `bun run build:profile` |
| `bun run deny` / `bun run audit:rust` | Required cargo-deny policy and additional cargo-audit report |
| `bun run fuzz:smoke` | [Four bounded targets](../fuzz/README.md) with cargo-fuzz and isolated nightly |

The packages ship TypeScript source. Generate bindings from Rust descriptors.
Run the build in a clean checkout because the emitter refreshes tracked
metadata. Review any changes before updating the two generated copies.
Zed and VS Code tasks use the same scripts. Use the format task for JS/TS.
No local TypeScript SDK, Oxc extension or editor-specific Bun formatter is required.


---

## Commit message convention

We follow [Conventional Commits](https://www.conventionalcommits.org/).

Format:

```
<type>(optional scope): <short description>

[optional body]

[optional footer]
```

### Allowed types

| Type       | Meaning                                  |
| ---------- | ---------------------------------------- |
| `feat`     | New feature                              |
| `fix`      | Bug fix                                  |
| `docs`     | Documentation only                       |
| `style`    | Formatting, no logic change              |
| `refactor` | Code change that is not a fix or feature |
| `perf`     | Performance improvement                  |
| `test`     | Adding or fixing tests                   |
| `build`    | Build system or dependencies             |
| `ci`       | CI configuration                         |
| `chore`    | Maintenance tasks                        |
| `revert`   | Revert a previous commit                 |

### Examples

```
feat(core): implement generational handle table
fix(types): correctly copy UTF-8 strings across FFI
docs: clarify zero-copy policy in DESIGN.md
refactor(macros): simplify #[bffi] expansion
chore: pin rust-toolchain to 1.98.0
```

Breaking changes:

```
feat(api)!: rename Handle to BffiHandle

BREAKING CHANGE: the public type `Handle` was renamed to `BffiHandle`.
```

---

## Branching and releases

### Branch model

| Branch          | Purpose                                                         |
| --------------- | --------------------------------------------------------------- |
| `main`          | Production branch. Stable, release-ready code only.             |
| `dev/main`      | Integration branch. All feature work lands here through PRs.    |
| `dev/<feature>` | Feature branches (`dev/ffi-handles`, `dev/error-mapping`, ...). |

- PRs into `main` are created **only by the project owner**, from `dev/main`.
- All development happens in `dev/<feature>` branches, cut from `dev/main`, merged back into `dev/main`.
- Branch names are kebab-case: `dev/ffi-handles`, `dev/fix-panic-mapping`.

```mermaid
gitGraph
   commit id: "initial"
   branch dev/main
   branch dev/feature
   commit id: "feature work"
   commit
   checkout dev/main
   merge dev/feature id: "PR: 1 approve"
   checkout main
   merge dev/main tag: "v0.1.0" id: "owner only"
```

### Review rules

- PR `dev/<feature>` → `dev/main`: at least **1 approval** (owner or maintainer) and green CI (the `ci.yml` GitHub Actions workflow; `bun run ci` locally).
- PR `dev/main` → `main`: owner only, on a release merge (see tags below).
- Reviews follow the PR template checklist (fmt, clippy, tests, lint, docs).

### Tags

- Tags are `v<semver>` (e.g. `v0.1.0`) and are created **only on `main`**, only by the owner.
- Tags are **annotated** (`git tag -a v0.1.0 -m "..."`) and point at the merge commit of `dev/main` → `main`.
- The version in `Cargo.toml` / `package.json` is bumped in the same release merge; the merge commit is `chore(release): v0.1.0`.
- W17 uses isolated build artifacts only. Do not tag the candidate.

---

## Pull requests

1. Fork the repository and create a branch from `dev/main`.
2. Make a focused change (one logical unit per PR).
3. Ensure `bun run ci` passes (lint, typecheck, fmt, clippy, tests).
4. Fill in the pull request template.
5. Link related issues if any.
6. Be ready to discuss design decisions - we care about long-term consistency with `DESIGN.md`.

### PR title

Prefer the same Conventional Commits style as commit messages.

---

## Issues

Use the provided issue templates:

- **Bug report**
- **Feature request**
- **Design / architecture question**

When reporting a bug, include:

- Bun version (`bun --version`)
- Rust version (`rustc --version`)
- OS and architecture
- Minimal reproduction if possible

---

## Safety and architecture reminders

- Default data path is **copy**, not zero-copy.
- Zero-copy only through `bffi::unsafe_zero_copy`.
- Handles are Generational Index + type-tag.
- No Node.js / Deno compatibility code.
- Do not commit secrets, personal AI config folders (`.grok`, `.claude`, `.codex`, …), or `.env` files.

---

## Code of conduct

Be respectful. See [CODE_OF_CONDUCT.md](https://github.com/z2net/bffi-rs/blob/main/docs/CODE_OF_CONDUCT.md).

Harassment, toxic behavior, or bad-faith contributions will not be tolerated.

---

## License

By contributing you agree that your contributions are licensed under the **MIT** license.

---

## Questions?

- Open a GitHub Discussion or Issue
- Email: **contact@z2net.com**
