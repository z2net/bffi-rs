# bffi-rs

<div align="center">

[![Bun](https://img.shields.io/badge/Bun-%3E%3D1.4.2-F472B6?logo=bun&logoColor=white)](https://bun.sh)
[![Rust](https://img.shields.io/badge/Rust-1.98.0-DEA584?logo=rust&logoColor=white)](https://www.rust-lang.org)
[![License: MIT](https://img.shields.io/badge/License-MIT-3DA639?logo=opensourceinitiative&logoColor=white)](../../../LICENSE)
[![GitHub Issues](https://img.shields.io/github/issues/z2net/bffi-rs)](https://github.com/z2net/bffi-rs/issues)
[![GitHub Pull Requests](https://img.shields.io/github/issues-pr/z2net/bffi-rs)](https://github.com/z2net/bffi-rs/pulls)

[English](../../../README.md) | [Русский](../ru/README.md) | **简体中文**

</div>

bffi 通过 `bun:ffi` 和薄层 C ABI 连接 Rust 与 Bun。

0.3.0 是尚未发布的候选版本。默认使用 full-1（ABI 2、模式 3、wire 3、E2）。
源码构建最低要求 Rust 1.88.0。参阅[各提交的验证结果](../../CI-CD.md#candidate-evidence)。

## 文档

- [docs/DESIGN.md](../../DESIGN.md) - 架构与决策
- [crates/bffi/CALLING-CONVENTION.md](../../../crates/bffi/CALLING-CONVENTION.md) - C ABI 契约(每一次跨界,含回调导出)
- [docs/CONTRIBUTING.md](../../CONTRIBUTING.md) - 如何贡献(分支、提交、PR)
- [AGENTS.md](../../../AGENTS.md) - 面向人类与 AI 代理的工程规则
- [packages/bffi](../../../packages/bffi) - `@z2net/bffi`:类型化加载器 + 构建流水线(见其 README)
- [packages/bffi-cli](../../../packages/bffi-cli) - `@z2net/bffi-cli`:`bffi` CLI(init、inspect、build、check、doctor、codegen、pack、fetch)
- [packages/native](../../../packages/native) - `@z2net/bffi-native`:参考原生模块(平台 npm 包家族)
- [bffi-examples](https://github.com/z2net/bffi-examples) - 示例模块,每一个同时也是一个 e2e 测试套件(sqlite、records、streams、errors、async、event-loop、callbacks、workers、wry)
- [SECURITY.md](../../../SECURITY.md) - 安全策略
- [CONTACT.md](../../../CONTACT.md) - 联系方式

## 环境要求

- [Bun](https://bun.sh) >= 1.4.2(最低运行时版本; 开发、CI 和发布构建使用 **Bun 1.5.0**).
- 开发固定使用 Rust 1.98.0。使用预编译包无需 Rust。
- bash(commit-msg 钩子需要;macOS/Linux 预装,Windows 上为 Git Bash)

## 组件

| 部分 | 用途 |
| ---- | ------- |
| `crates/bffi` | **Rust 门面 crate**([crates.io/crates/bffi](https://crates.io/crates/bffi)):整个技术栈作为 feature 门控模块(core、types、error、object、dts、build、callback、event-loop、async)+ 门面 + 宏再导出 |
| `crates/bffi-macros` | proc-macro crate([crates.io/crates/bffi-macros](https://crates.io/crates/bffi-macros)):`#[bffi_export]`、`bffi_module!`，旧版 ABI 1 使用 `#[bffi]`、`#[bffi_async]`、`#[bffi_class]`、`#[bffi_impl]`、`#[bffi_constructor]` |
| `crates/bffi-native` | 参考 cdylib(`add`/`shout`/`version`/`roundtrip` + 运行时 ABI);`@z2net/bffi-native` 平台包家族的源头 |
| `packages/bffi` | 仅限 Bun 的 JS 集成包:配置、完整流水线(build → json → api.gen)、类型化加载器(npm: `@z2net/bffi`) |
| `packages/bffi-cli` | `bffi` CLI:init、inspect、build、codegen、pack、fetch、check、doctor(npm: `@z2net/bffi-cli`) |

## 快速开始

在 Linux 仓库根目录执行 `bun install --frozen-lockfile --ignore-scripts`
和 `bun run build:native`。将示例保存为 `demo.ts`，运行 `bun demo.ts`。
显式路径会跳过包摘要验证。预期输出为 `42 HELLO Bun! 0.3.0 pong`。
撤销回调，在所属线程用 `pump` 重试 `close`，直到返回 `closed`。

```ts
import { manageSession } from "@z2net/bffi";
import { createNative } from "./packages/native/src/index.ts";

const api = await createNative("./target/release/libbffi_native.so");
const session = manageSession(api);
try {
  session.run(a => {
    const ticket = a.callbacks.bind("handler", text => text === "ping" ? "pong" : "unexpected");
    try {
      console.log(a.add(20, 22), a.shout("Bun"), a.version(), a.roundtrip(ticket));
    } finally {
      a.callbacks.revoke(ticket);
    }
  });
} finally {
  while (await session.close({ pump: api.pump, timeoutMs: 500 }) !== "closed") {
    await Bun.sleep(10);
  }
}
```

## 从 0.2.3 迁移

配置版本保持 `bffi: 1`。旧项目保留 `createApiFromJson`，添加 `abi: 1`，
使用 `--abi 1` 并将原始 JSON 文本传给 `load(source, path, { abi: 1 })`。
迁移到 full-1 时一起重新生成库、描述文件和包装器。[Fast-1](../../FAST-1.md)
需要单独构建 ABI 2 库（模式和 wire 4、错误版本 3），并指定 `--profile fast-1`。
不会自动切换。只加载可信库。

参阅[类型与资源](../../TYPE-SUPPORT.md#full-1-availability)及[生成步骤](../../CONTRIBUTING.md#reference-generation)。

## 约定

- Conventional Commits 由 `commit-msg` 钩子(`scripts/commit-msg.sh`)强制执行。
- pre-commit 使用 Bun 脚本运行 lint、格式检查、类型检查和 Clippy。
- pre-push 运行 workspace 测试。
- CI 根据变更路径选择检查。详见 [CI 与发布](../../CI-CD.md)。

## 诊断

运行 `bffi check --json --diff` 可定位过期的绑定，无需加载本机库。在可信项目中，`bffi doctor` 还会检查 Bun、Cargo 和 rustc。参阅[诊断说明](../../../packages/bffi-cli/README.md#diagnostic-contract)。

`bun bffi inspect manifest.json` 默认仅读取元数据。仅在显式指定 `--library` 时加载可信库。
参阅 [Bun 插件](../../BUN-PLUGIN.md)、[性能分析](../../../scripts/profiling/README.md)和[兼容性测试](../../CI-CD.md#runtime-policy)。

## 许可证

[MIT](../../../LICENSE)
