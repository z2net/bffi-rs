# bffi-rs

<div align="center">

[![Bun](https://img.shields.io/badge/Bun-%3E%3D1.4.2-F472B6?logo=bun&logoColor=white)](https://bun.sh)
[![Rust](https://img.shields.io/badge/Rust-1.98.0-DEA584?logo=rust&logoColor=white)](https://www.rust-lang.org)
[![License: MIT](https://img.shields.io/badge/License-MIT-3DA639?logo=opensourceinitiative&logoColor=white)](../../../LICENSE)
[![GitHub Issues](https://img.shields.io/github/issues/z2net/bffi-rs)](https://github.com/z2net/bffi-rs/issues)
[![GitHub Pull Requests](https://img.shields.io/github/issues-pr/z2net/bffi-rs)](https://github.com/z2net/bffi-rs/pulls)

[English](../../../README.md) | **Русский** | [简体中文](../zh-CN/README.md)

</div>

bffi связывает Rust и Bun через `bun:ffi` и тонкий C ABI.

0.3.0 — неопубликованный кандидат. По умолчанию выбран full-1 (ABI 2, схема 3, wire 3, E2).
Минимальная версия Rust для сборки — 1.88.0. [Проверки по коммитам](../../CI-CD.md#candidate-evidence).

## Документация

- [docs/DESIGN.md](../../DESIGN.md) - архитектура и принятые решения
- [crates/bffi/CALLING-CONVENTION.md](../../../crates/bffi/CALLING-CONVENTION.md) - контракт C ABI (все пересечения границы, включая callback-экспорты)
- [docs/CONTRIBUTING.md](../../CONTRIBUTING.md) - как вносить изменения (ветки, коммиты, PR)
- [AGENTS.md](../../../AGENTS.md) - правила для людей и ИИ-агентов
- [packages/bffi](../../../packages/bffi) - `@z2net/bffi`: типизированный лоадер + пайплайн сборки (подробности в его README)
- [packages/bffi-cli](../../../packages/bffi-cli) - `@z2net/bffi-cli`: CLI `bffi` (init, inspect, build, check, doctor, codegen, pack, fetch)
- [packages/native](../../../packages/native) - `@z2net/bffi-native`: эталонный нативный модуль (семейство платформенных npm-пакетов)
- [bffi-examples](https://github.com/z2net/bffi-examples) - примеры-модули, каждый из них ещё и набор e2e-тестов (sqlite, records, streams, errors, async, event-loop, callbacks, workers, wry)
- [SECURITY.md](../../../SECURITY.md) - политика безопасности
- [CONTACT.md](../../../CONTACT.md) - контакты

## Требования

- [Bun](https://bun.sh) >= 1.4.2 (минимальная версия рантайма; разработка, CI и сборка релизов используют **Bun 1.5.0**).
- Для разработки закреплён Rust 1.98.0. Для готовых пакетов Rust не нужен.
- bash (для хука commit-msg; предустановлен на macOS/Linux, на Windows - Git Bash)

`bun:ffi` остаётся экспериментальным API самого Bun. Загружайте только доверенные нативные библиотеки. См. [CI/CD](../../CI-CD.md).

## Состав

| Часть | Назначение |
| ---- | ------- |
| `crates/bffi` | **Публикуемый крейт** ([crates.io/crates/bffi](https://crates.io/crates/bffi)): весь стек как feature-gated модули (core, types, error, object, dts, build, callback, event-loop, async) + фасад + реэкспорт макросов |
| `crates/bffi-macros` | Proc-macro крейт ([crates.io/crates/bffi-macros](https://crates.io/crates/bffi-macros)): `#[bffi_export]`, `bffi_module!`, для ABI 1 — `#[bffi]`, `#[bffi_async]`, `#[bffi_class]`, `#[bffi_impl]`, `#[bffi_constructor]` |
| `crates/bffi-native` | Эталонная cdylib (`add`/`shout`/`version`/`roundtrip` + рантайм ABI); источник семейства платформенных пакетов `@z2net/bffi-native` |
| `packages/bffi` | Bun-only JS-пакет интеграции: конфиг, полный пайплайн (build → json → api.gen), типизированный лоадер (npm: `@z2net/bffi`) |
| `packages/bffi-cli` | CLI `bffi`: init, inspect, build, codegen, pack, fetch, check, doctor (npm: `@z2net/bffi-cli`) |

## Быстрый старт

Из корня репозитория на Linux выполните `bun install --frozen-lockfile --ignore-scripts`
и `bun run build:native`. Сохраните пример в `demo.ts` и запустите `bun demo.ts`.
Явный путь обходит проверку хеша пакета. Ожидаемый результат — `42 HELLO Bun! 0.3.0 pong`.
Отзовите callback и вызывайте `close` с `pump` в потоке владельца до `closed`.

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

## Миграция с 0.2.3

Версия конфигурации остаётся `bffi: 1`. Для v1 сохраните `createApiFromJson`,
добавьте `abi: 1`, используйте `--abi 1` и `load(source, path, { abi: 1 })`
с исходным текстом JSON. Для перехода на full-1 пересоберите библиотеку,
описание и обёртку вместе. [Fast-1](../../FAST-1.md) требует отдельной
сборки ABI 2 (схема и wire 4, версия ошибок 3) и `--profile fast-1`.
Автоматического переключения нет. Загружайте только доверенные библиотеки.

См. [типы и ресурсы](../../TYPE-SUPPORT.md#full-1-availability) и [генерацию](../../CONTRIBUTING.md#reference-generation).

## Конвенции

- Conventional Commits проверяются хуком `commit-msg` (`scripts/commit-msg.sh`).
- Pre-commit вызывает Bun-скрипты для линта, форматирования, проверки типов и Clippy.
- Pre-push запускает тесты workspace.
- CI выбирает проверки по изменённым путям. См. [CI и выпуск](../../CI-CD.md).

## Диагностика

Команда `bffi check --json --diff` покажет расхождения без загрузки библиотеки. В доверенном проекте `bffi doctor` проверит также Bun, Cargo и rustc. См. [описание диагностики](../../../packages/bffi-cli/README.md#diagnostic-contract).

`bun bffi inspect manifest.json` читает метаданные. Только явный `--library`
загружает доверенную библиотеку. См. [плагин Bun](../../BUN-PLUGIN.md),
[профилирование](../../../scripts/profiling/README.md) и [матрицу проверок](../../CI-CD.md#runtime-policy).

## Лицензия

[MIT](../../../LICENSE)
