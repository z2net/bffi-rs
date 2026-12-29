# bffi-rs

[V11–V15](../../TYPE-SUPPORT.md#full-1-availability) 列出精确类型和类能力。clone 按 Rust 语义复制，retain 共享状态。transferTo 导出成功后关闭源票据，take/box 在准入时消耗票据。弱引用过期返回 null，失效票据报错。iter 同步，push/pull 异步。在原线程持续 pump 并重复 close 直至 closed。尚无有效的 A/B 配对数据，GP 仍待验证。旧绑定继续使用 createApiFromJson。

0.3.0-rc.1 尚未发布。默认选择 full-1（ABI 2、模式 3、wire 3、E2）。旧项目保留 `bffi: 1`，添加 `abi: 1`，读取旧 JSON 时显式使用 `--abi 1`。没有自动回退。只加载可信库。`fb24baf` 已通过 Linux 上的 Rust 1.88.0 源码和软件包使用方检查。开发固定 Rust 1.98.0 和 Bun 1.5.0。预编译包无需 Rust。Bun 1.4.x 从 1.4.2 起尽力支持。

[fast-1](../../FAST-1.md) 需要单独构建，客户端必须选择相同的配置。旧库使用 `load(source, path, { abi: 1 })`。[软件包验证](../../CI-CD.md#candidate-evidence) 尚未完成。

<div align="center">

[![Bun](https://img.shields.io/badge/Bun-%3E%3D1.4.2-F472B6?logo=bun&logoColor=white)](https://bun.sh)
[![Rust](https://img.shields.io/badge/Rust-1.98.0-DEA584?logo=rust&logoColor=white)](https://www.rust-lang.org)
[![License: MIT](https://img.shields.io/badge/License-MIT-3DA639?logo=opensourceinitiative&logoColor=white)](https://github.com/z2net/bffi-rs/blob/main/LICENSE)
[![GitHub Issues](https://img.shields.io/github/issues/z2net/bffi-rs)](https://github.com/z2net/bffi-rs/issues)
[![GitHub Pull Requests](https://img.shields.io/github/issues-pr/z2net/bffi-rs)](https://github.com/z2net/bffi-rs/pulls)

[English](https://github.com/z2net/bffi-rs/blob/main/README.md) | [Русский](https://github.com/z2net/bffi-rs/blob/main/docs/i18n/ru/README.md) | **简体中文**

</div>

bffi 将 Bun 1.5.x 作为项目的 LTS 系列，开发、必需的 CI 和发布固定使用 1.5.0。
Bun 1.4.x 从 1.4.2 起仅尽力兼容 (BE)，不维护独立实现。这是 bffi 自身的支持策略。



Bun 的绑定框架 - [Bun](https://bun.sh) 的 napi-rs 等价物,构建于 `bun:ffi` 与一层薄 C ABI 之上。用 Rust 编写,自底向上,由多个小而专一的 crate 组成。

架构见 [docs/DESIGN.md](https://github.com/z2net/bffi-rs/blob/main/docs/DESIGN.md),项目工程规则见 [AGENTS.md](https://github.com/z2net/bffi-rs/blob/main/AGENTS.md)。

## 文档

- [docs/DESIGN.md](https://github.com/z2net/bffi-rs/blob/main/docs/DESIGN.md) - 架构与决策
- [crates/bffi/CALLING-CONVENTION.md](https://github.com/z2net/bffi-rs/blob/main/crates/bffi/CALLING-CONVENTION.md) - C ABI 契约(每一次跨界,含回调导出)
- [docs/CONTRIBUTING.md](https://github.com/z2net/bffi-rs/blob/main/docs/CONTRIBUTING.md) - 如何贡献(分支、提交、PR)
- [AGENTS.md](https://github.com/z2net/bffi-rs/blob/main/AGENTS.md) - 面向人类与 AI 代理的工程规则
- [packages/bffi](https://github.com/z2net/bffi-rs/blob/main/packages/bffi) - `@z2net/bffi`:类型化加载器 + 构建流水线(见其 README)
- [packages/bffi-cli](https://github.com/z2net/bffi-rs/blob/main/packages/bffi-cli) - `@z2net/bffi-cli`:`bffi` CLI(init、inspect、build、check、doctor、codegen、pack、fetch)
- [packages/native](https://github.com/z2net/bffi-rs/blob/main/packages/native) - `@z2net/bffi-native`:参考原生模块(平台 npm 包家族)
- [bffi-examples](https://github.com/z2net/bffi-examples) - 示例模块,每一个同时也是一个 e2e 测试套件(sqlite、records、streams、errors、async、event-loop、callbacks、workers、wry)
- [SECURITY.md](https://github.com/z2net/bffi-rs/blob/main/SECURITY.md) - 安全策略
- [CONTACT.md](https://github.com/z2net/bffi-rs/blob/main/CONTACT.md) - 联系方式

## 环境要求

- [Bun](https://bun.sh) >= 1.4.2(最低运行时版本; 开发、CI 和发布构建使用 **Bun 1.5.0**).
- Rust 1.98.0(经 `rust-toolchain.toml` 锁定;rustup 会自动安装)
- bash(commit-msg 钩子需要;macOS/Linux 预装,Windows 上为 Git Bash)

## 组件

| 部分 | 用途 |
| ---- | ------- |
| `crates/bffi` | **已发布的 crate**([crates.io/crates/bffi](https://crates.io/crates/bffi)):整个技术栈作为 feature 门控模块(core、types、error、object、dts、build、callback、event-loop、async)+ 门面 + 宏再导出 |
| `crates/bffi-macros` | proc-macro crate([crates.io/crates/bffi-macros](https://crates.io/crates/bffi-macros)):`#[bffi]`、`#[bffi_async]`、`#[bffi_class]`、`#[bffi_impl]`、`#[bffi_constructor]` |
| `crates/bffi-native` | 参考 cdylib(`add`/`shout`/`version` + 运行时 ABI);`@z2net/bffi-native` 平台包家族的源头 |
| `packages/bffi` | 仅限 Bun 的 JS 集成包:配置、完整流水线(build → json → api.gen)、类型化加载器(npm: `@z2net/bffi`) |
| `packages/bffi-cli` | `bffi` CLI:init、inspect、build、codegen、pack、fetch、check、doctor(npm: `@z2net/bffi-cli`) |

## 快速开始

使用匹配的本地 RC 包执行 `bun bffi init`、`bun bffi build` 和 `bun bffi check`。参见[生成步骤](../../CONTRIBUTING.md#reference-generation)。

## 生成的 TypeScript API

使用 `generate(source)` 和生成模块中的 `load(path)`。参见[回调示例](../../../README.md#generated-typescript-api)。

## 约定

- Conventional Commits 由 `commit-msg` 钩子(`scripts/commit-msg.sh`)强制执行。
- pre-commit 使用 Bun 脚本运行 lint、格式检查、类型检查和 Clippy。
- pre-push 运行 workspace 测试。
- CI 根据变更路径选择检查。详见 [CI 与发布](../../CI-CD.md)。

## 许可证

[MIT](https://github.com/z2net/bffi-rs/blob/main/LICENSE)

## 诊断

运行 `bffi check --json --diff` 可定位过期的绑定，无需加载本机库。在可信项目中，`bffi doctor` 还会检查 Bun 和 Cargo。参阅[诊断说明](../../../packages/bffi-cli/README.md#diagnostic-contract)。

`bun bffi inspect manifest.json` 默认仅读取元数据。仅在显式指定 `--library` 时加载可信库。
参阅 [Bun 插件](../../BUN-PLUGIN.md)、[性能分析](../../../scripts/profiling/README.md)和[兼容性测试](../../CI-CD.md#runtime-policy)。
