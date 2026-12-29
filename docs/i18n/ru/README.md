# bffi-rs

[V11–V15](../../TYPE-SUPPORT.md#full-1-availability) описывают точные типы и возможности классов. clone создаёт отдельный объект по правилам Rust, retain разделяет состояние. transferTo закрывает исходный ticket при экспорте, take/box поглощает его при допуске. Истёкший weak возвращает null, устаревший ticket даёт ошибку. iter синхронен, push/pull асинхронны. Вызывайте pump и повторяйте close на том же потоке до closed. Валидных пар A/B пока нет, GP открыт. Для v1 используйте createApiFromJson.

Версия 0.3.0-rc.1 пока не опубликована. По умолчанию используется full-1 (ABI 2, схема 3, wire 3, E2). В старом проекте сохраните `bffi: 1`, добавьте `abi: 1` и явно укажите `--abi 1` для старого JSON. Автоматического отката нет. Загружайте только доверенные библиотеки. Для `fb24baf` проверены исходники и пакет на Linux с Rust 1.88.0. Для разработки закреплены Rust 1.98.0 и Bun 1.5.0. Для готовых пакетов Rust не нужен. Bun 1.4.x с 1.4.2 поддерживается по возможности.

Для [fast-1](../../FAST-1.md) нужна отдельная сборка с тем же профилем у клиента. Для старой библиотеки используйте `load(source, path, { abi: 1 })`. [Проверки пакетов](../../CI-CD.md#candidate-evidence) ещё не завершены.

<div align="center">

[![Bun](https://img.shields.io/badge/Bun-%3E%3D1.4.2-F472B6?logo=bun&logoColor=white)](https://bun.sh)
[![Rust](https://img.shields.io/badge/Rust-1.98.0-DEA584?logo=rust&logoColor=white)](https://www.rust-lang.org)
[![License: MIT](https://img.shields.io/badge/License-MIT-3DA639?logo=opensourceinitiative&logoColor=white)](https://github.com/z2net/bffi-rs/blob/main/LICENSE)
[![GitHub Issues](https://img.shields.io/github/issues/z2net/bffi-rs)](https://github.com/z2net/bffi-rs/issues)
[![GitHub Pull Requests](https://img.shields.io/github/issues-pr/z2net/bffi-rs)](https://github.com/z2net/bffi-rs/pulls)

[English](https://github.com/z2net/bffi-rs/blob/main/README.md) | **Русский** | [简体中文](https://github.com/z2net/bffi-rs/blob/main/docs/i18n/zh-CN/README.md)

</div>

В bffi линия Bun 1.5.x обозначена LTS. Разработка, обязательный CI и выпуск
используют 1.5.0. Bun 1.4.x начиная с 1.4.2 поддерживается по возможности
(BE), без отдельной реализации. Это политика bffi.



Фреймворк привязок для Bun - аналог `napi-rs` для [Bun](https://bun.sh), построенный на `bun:ffi` и тонком C ABI. Написан на Rust, снизу вверх, из небольших специализированных крейтов.

Архитектура описана в [docs/DESIGN.md](https://github.com/z2net/bffi-rs/blob/main/docs/DESIGN.md), инженерные правила проекта - в [AGENTS.md](https://github.com/z2net/bffi-rs/blob/main/AGENTS.md).

## Документация

- [docs/DESIGN.md](https://github.com/z2net/bffi-rs/blob/main/docs/DESIGN.md) - архитектура и принятые решения
- [crates/bffi/CALLING-CONVENTION.md](https://github.com/z2net/bffi-rs/blob/main/crates/bffi/CALLING-CONVENTION.md) - контракт C ABI (все пересечения границы, включая callback-экспорты)
- [docs/CONTRIBUTING.md](https://github.com/z2net/bffi-rs/blob/main/docs/CONTRIBUTING.md) - как вносить изменения (ветки, коммиты, PR)
- [AGENTS.md](https://github.com/z2net/bffi-rs/blob/main/AGENTS.md) - правила для людей и ИИ-агентов
- [packages/bffi](https://github.com/z2net/bffi-rs/blob/main/packages/bffi) - `@z2net/bffi`: типизированный лоадер + пайплайн сборки (подробности в его README)
- [packages/bffi-cli](https://github.com/z2net/bffi-rs/blob/main/packages/bffi-cli) - `@z2net/bffi-cli`: CLI `bffi` (init, inspect, build, check, doctor, codegen, pack, fetch)
- [packages/native](https://github.com/z2net/bffi-rs/blob/main/packages/native) - `@z2net/bffi-native`: эталонный нативный модуль (семейство платформенных npm-пакетов)
- [bffi-examples](https://github.com/z2net/bffi-examples) - примеры-модули, каждый из них ещё и набор e2e-тестов (sqlite, records, streams, errors, async, event-loop, callbacks, workers, wry)
- [SECURITY.md](https://github.com/z2net/bffi-rs/blob/main/SECURITY.md) - политика безопасности
- [CONTACT.md](https://github.com/z2net/bffi-rs/blob/main/CONTACT.md) - контакты

## Требования

- [Bun](https://bun.sh) >= 1.4.2 (минимальная версия рантайма; разработка, CI и сборка релизов используют **Bun 1.5.0**).
- Rust 1.98.0 (закреплён через `rust-toolchain.toml`; rustup установит его сам)
- bash (для хука commit-msg; предустановлен на macOS/Linux, на Windows - Git Bash)

`bun:ffi` остаётся экспериментальным API самого Bun. Загружайте только доверенные нативные библиотеки. См. [CI/CD](../../CI-CD.md).

## Состав

| Часть | Назначение |
| ---- | ------- |
| `crates/bffi` | **Публикуемый крейт** ([crates.io/crates/bffi](https://crates.io/crates/bffi)): весь стек как feature-gated модули (core, types, error, object, dts, build, callback, event-loop, async) + фасад + реэкспорт макросов |
| `crates/bffi-macros` | Proc-macro крейт ([crates.io/crates/bffi-macros](https://crates.io/crates/bffi-macros)): `#[bffi]`, `#[bffi_async]`, `#[bffi_class]`, `#[bffi_impl]`, `#[bffi_constructor]` |
| `crates/bffi-native` | Эталонная cdylib (`add`/`shout`/`version` + рантайм ABI); источник семейства платформенных пакетов `@z2net/bffi-native` |
| `packages/bffi` | Bun-only JS-пакет интеграции: конфиг, полный пайплайн (build → json → api.gen), типизированный лоадер (npm: `@z2net/bffi`) |
| `packages/bffi-cli` | CLI `bffi`: init, inspect, build, codegen, pack, fetch, check, doctor (npm: `@z2net/bffi-cli`) |

## Быстрый старт

Для точного локального комплекта RC выполните `bun bffi init`, `bun bffi build` и `bun bffi check`. См. [генерацию](../../CONTRIBUTING.md#reference-generation).

## Генерируемый типизированный API

Используйте `generate(source)` и `load(path)` из сгенерированного модуля. [Пример с callback](../../../README.md#generated-typescript-api).

## Конвенции

- Conventional Commits проверяются хуком `commit-msg` (`scripts/commit-msg.sh`).
- Pre-commit вызывает Bun-скрипты для линта, форматирования, проверки типов и Clippy.
- Pre-push запускает тесты workspace.
- CI выбирает проверки по изменённым путям. См. [CI и выпуск](../../CI-CD.md).

## Лицензия

[MIT](https://github.com/z2net/bffi-rs/blob/main/LICENSE)

## Диагностика

Команда `bffi check --json --diff` покажет расхождения без загрузки библиотеки. В доверенном проекте `bffi doctor` проверит также Bun и Cargo. См. [описание диагностики](../../../packages/bffi-cli/README.md#diagnostic-contract).

`bun bffi inspect manifest.json` читает метаданные. Только явный `--library`
загружает доверенную библиотеку. См. [плагин Bun](../../BUN-PLUGIN.md),
[профилирование](../../../scripts/profiling/README.md) и [матрицу проверок](../../CI-CD.md#runtime-policy).
