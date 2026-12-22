# 参与 bffi-rs 开发

本页是摘要。以[英文规则](../../../AGENTS.md)和[命令表](../../CONTRIBUTING.md#useful-commands)为准。

- 项目仅面向 Bun。工具链固定为 Rust 1.98.0 和 Bun 1.5.0。
  1.5.x 是项目的 LTS 系列，1.4.2–1.4.5 尽力兼容。
- 从根目录运行 `bun install --frozen-lockfile` 和 `bun run ci`。
  `bun test` 运行 JS 测试，`bun run test` 还覆盖 Rust。
  使用 `bun run test:native` 验证原生边界。
- 阅读[设计](../../DESIGN.md)和[调用约定](../../../crates/bffi/CALLING-CONVENTION.md)。
  保持分层、Cargo 特性和共享校验逻辑。根据 Rust 描述生成 API。
- 默认复制数据。使用 `bffi::unsafe_zero_copy` 时说明生命周期。
  检查句柄的类型和代数，每个资源只释放一次。禁止 panic 跨越 ABI。
  在所属 JS 线程执行回调。
- 从 `dev/main` 创建 `dev/<feature>`，通过 PR 合回。需要一次批准且 CI 通过。
  遵循 Conventional Commits。只有所有者可以从 `dev/main` 向 `main`
  提交 PR，并在 main 上创建带注释的发布标签。
- 更新 CHANGELOG、包 README 和相关文档。禁止提交密钥和构建产物。
  参见 [CI 与发布](../../CI-CD.md)。
