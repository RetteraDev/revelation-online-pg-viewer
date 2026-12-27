# RevOnline

Набор инструментов для работы с ресурсами клиента Revelation Online (`.pg` архивы, скрипты, модели) и web-viewer для их просмотра.

## Состав проекта

- `core/` — Rust-библиотека `revonline_core` (основная логика).
- `web/` — web-приложение (Vite + React + TypeScript) для просмотра содержимого игровых архивов в браузере.
- `tools/` — вспомогательные Python-скрипты для разборки/распаковки.
- `core/examples/` — CLI-примеры для работы с архивами и скриптами.

## Возможности

### Core (Rust)

- Чтение `.pg` архивов форматов `ytgp` и `2ggb`: заголовок, TOC, листинг директорий, извлечение файлов.
- Дешифрование TOC/листингов (AES/XOR-схемы, зависящие от формата).
- Декодирование содержимого файлов (raw / сжатые варианты, включая LZ4/LZO-подобные формы, используемые в архивах).
- Виртуальная файловая система (VFS) поверх набора `.pg`:
  - индексация архивов из каталога `res/`;
  - разрешение файла по пути с приоритетом «более поздний архив по порядку списка» (game-like lookup);
  - объединённые листинги директорий.
- Поддержка Python 2.7-скриптов (`.o` / `.pyo` / `.pyc`):
  - чтение marshal-формата Python 2.7;
  - нормализация game-варианта в standard marshal;
  - дизассемблирование/декомпиляция через `pycdc` (feature `py27`).
- WASM API для web-клиента (feature `wasm`): индексация архивов, листинг, чтение файлов, декомпиляция.

### Web-viewer (`web/`)

- Открытие папки с игровыми ресурсами (обычно `res/`) через File System Access API / выбор папки.
- Индексация `.pg` архивов в браузере (WASM), кэширование индекса в IndexedDB.
- Просмотр объединённого дерева ресурсов (VFS).
- Предпросмотр файлов:
  - текстовые/конфигурационные файлы — в редакторе на базе Monaco;
  - изображения (в т.ч. `.dds`) — просмотр в браузере;
  - аудио/видео — встроенное воспроизведение;
  - 3D-модели — просмотр через Three.js (`ModelViewer`);
  - Python-скрипты (`.o` / `.pyo` / `.pyc`) — декомпиляция в worker.
- Скачивание выбранного файла.

## Структура репозитория

```text
core/
  src/
    lib.rs        # экспорт модулей
    pg.rs         # парсинг/чтение .pg (ytgp/2ggb), ключи путей
    vfs.rs        # VFS поверх набора архивов
    wasm_api.rs   # WASM-биндинги для web
    py27/         # marshal/opcode/disasm/decompile для Python 2.7
  examples/       # CLI-примеры (pg_list/pg_extract/py_decompile и др.)
web/
  src/
    App.tsx       # основное приложение
    components/   # CodeViewer (Monaco), ModelViewer (Three.js), UI
    lib/          # работа с WASM/VFS, загрузка моделей, DDS, кэш индекса
    workers/      # фоновые задачи (например, декомпиляция)
    wasm/pkg/     # собранный wasm-пакет (генерируется)
tools/
  unpack_pg.py
  decompile_entities_rs.py
```

## Требования

- Rust toolchain (`cargo`), для WASM-сборки — target `wasm32-unknown-unknown` и `wasm-pack`.
- Node.js + npm (для `web/`).

## Сборка и запуск

### Проверка Rust-ядра

```powershell
cd core
cargo check
```

### Проверка WASM-сборки

```powershell
cd core
cargo check -p revonline_core --target wasm32-unknown-unknown --no-default-features --features wasm
```

### Сборка WASM-пакета для web

```powershell
cd core
npx --yes wasm-pack build --target web --out-dir ../web/src/wasm/pkg --release -- --no-default-features --features wasm,py27
```

> Если `web/src/wasm/pkg` уже собран и API Rust/WASM не менялся, пересборка не нужна.

### Запуск web-viewer

```powershell
cd web
npm install
npm run dev
```

После запуска откройте приложение в браузере и выберите папку `res/` клиента игры.

## CLI-примеры (core)

```powershell
cd core

# Список содержимого архива
cargo run --example pg_list -- "C:\Games\RevOnline\res\char.pg"

# Извлечение архива
cargo run --example pg_extract -- "C:\Games\RevOnline\res\char.pg" "C:\out\char"

# Декомпиляция Python-скрипта (.o/.pyo/.pyc)
cargo run --release --example py_decompile -- "C:\path\to\script.o"
```

## Ограничения / примечания

- VFS реализует game-like разрешение по набору `.pg` из `res/`; поддержка всех возможных вариантов упаковки/компоновки ресурсов может быть неполной.
- Декомпиляция Python 2.7 зависит от возможностей `pycdc` и качества входного байткода; результат может отличаться от исходника.
- Проект ориентирован на исследование/просмотр ресурсов и обратную разработку форматов.
