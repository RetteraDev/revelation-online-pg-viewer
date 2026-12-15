# RevOnline Tools

Инструменты для работы с файлами Revelation Online.

Основа проекта — Rust-ядро (`core/`), которое умеет:
- читать игровые `.pg` архивы (`ytgp` / `2ggb`): TOC, листинги директорий, чтение/декодирование файлов;
- работать с набором архивов (VFS): искать файл по хэшу пути и брать первое совпадение по порядку архивов, объединять листинги директорий из нескольких архивов;
- декомпилировать Python 2.7 байткод (`.o` / `.pyo` / `.pyc`) через `pycdc` (с ремапом игровых опкодов).

Поверх ядра есть web-viewer (`web/`): WASM-сборка ядра + UI для просмотра содержимого.

## Структура

```text
core/                      # Rust-ядро
  src/pg.rs                # Парсер/декодер/упаковщик .pg (ytgp/2ggb)
  src/vfs.rs               # VFS поверх нескольких .pg (game-like lookup + merged listings)
  src/wasm_api.rs          # WASM API для web
  src/py27/                # Marshal/opcode remap/disasm/decompile для Python 2.7
web/                       # Web-viewer (Vite + React + wasm pkg)
tools/                     # Вспомогательные скрипты (распаковка/рендер/эксперименты)
notes/                     # Заметки по форматам/рендеру
```

## Как это работает

### `.pg` архивы

- Поддерживаются форматы `ytgp` и `2ggb`.
- TOC и листинги директорий расшифровываются (AES/XOR в зависимости от формата).
- Записи файлов декодируются по типу (`raw` / сжатые варианты, включая LZ4/LZO-варианты, используемые игрой).
- Идентификация ресурса внутри архива — по ключу `MD5(lower(path) + "sha1")` (как в клиенте).

### Game-like VFS (несколько архивов)

- загружаются метаданные (header+TOC) всех `.pg` из `res/`;
- файл резолвится по ключу пути: **первое совпадение по порядку архивов выигрывает**;
- листинг директории собирается как объединение `__d__`-листингов из всех архивов.

У игры встречаются cross-archive ссылки, split-архивы и неполные/общие листинги — одиночный разбор одного `.pg` не отражает реальное поведение.

### Python 2.7 скрипты

- `.pyc/.pyo` читаются как marshal Python 2.7.
- `.o` (marshal без pyc-заголовка, с игровыми опкодами) нормализуются в pyc-представление с ремапом опкодов (`game -> standard`) и декомпилируются через `pycdc`.

## Web-viewer

Текущий сценарий: открыть **папку игры** (или папку с `res/`) в браузере.

- Web выбирает `.pg` файлы (предпочтительно из `res/`).
- В WASM загружаются header+TOC архивов.
- Дерево показывается как объединённое по всем архивам.
- Чтение/декодирование файлов выполняется лениво (по запросу, диапазонами).

> Примечание: если менялся Rust/WASM API, нужно пересобрать `web/src/wasm/pkg`.

## Сборка / проверка

Нужен Rust (`cargo`).

```powershell
$env:Path = [System.Environment]::GetEnvironmentVariable('Path','Machine') + ';' + [System.Environment]::GetEnvironmentVariable('Path','User')
cd C:\FromPC\reverse\RevOnline\core
cargo check
```

Проверка wasm-сборки (без генерации JS-биндингов):

```powershell
cd C:\FromPC\reverse\RevOnline\core
cargo check -p revonline_core --target wasm32-unknown-unknown --no-default-features --features wasm
```

Сборка wasm-пакета для web (когда нужен обновлённый `web/src/wasm/pkg`):

```powershell
cd C:\FromPC\reverse\RevOnline\core
npx --yes wasm-pack build --target web --out-dir ../web/src/wasm/pkg --release -- --no-default-features --features wasm,py27
```

## CLI-примеры (Rust)

```powershell
cd C:\FromPC\reverse\RevOnline\core

# Список директории внутри архива
cargo run --example pg_list -- "C:\Games\RevOnline\res\char.pg"

# Извлечение архива
cargo run --example pg_extract -- "C:\Games\RevOnline\res\char.pg" "C:\out\char"

# Декомпиляция одного скрипта
cargo run --release --example py_decompile -- "C:\path\to\script.o"
```

## Ограничения / заметки

- Для game-like поведения ориентируемся на VFS-резолв по архивам, а не на одиночный `.pg`.
- Некоторые архивы/данные в игре могут иметь нестандартные индексные особенности (cross-archive listing’и, split-чанки, служебные записи) — это учитывается в подходе с VFS.
- В репозитории есть экспериментальные скрипты/заметки (`tools/`, `notes/`), они не все являются основным пользовательским сценарием.
