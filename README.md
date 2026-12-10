# RevOnline Tools

Инструмент для реверса архивов Revelation Online.

Сейчас в репозитории есть рабочее Rust-ядро, которое умеет:
- читать игровые архивы `.pg` (modern `ytgp`), лениво обходить дерево файлов внутри архива, читать/распаковывать отдельный файл без полной распаковки архива, распаковывать архив целиком;
- декомпилировать Python 2.7 скрипты игры (`.o` / `.pyo`) через `pycdc`.

Проект собирается как основа для двух сценариев:
- web-просмотрщик (WASM, обработка файлов локально в браузере);
- локальный CLI для распаковки/декомпиляции и патчей.

## Что внутри

```text
core/                      # Rust-ядро (библиотека + examples)
  src/pg.rs                # Парсер/читалка .pg
  src/py27/marshal.rs      # Marshal Python 2.7 + нормализация в .pyc
  src/py27/opcodes.rs      # Загрузка карты опкодов
  src/py27/opcode_map.json # Проверенная карта game<->standard opcodes
  src/py27/disasm.rs       # Дизассемблер (для отладки/проверок)
  src/py27/decompile.rs    # Декомпиляция через pycdc
  examples/pg_demo.rs      # Ручная проверка .pg
  examples/py_decompile.rs # Декомпиляция одного скрипта
tools/
  decompile_entities_rs.py # Батч-раннер: массовая декомпиляция через Rust-бинарник
```

## Как это работает

### 1. Архивы `.pg`

Поддерживается только актуальный формат `ytgp`, который используется в актуальных архивах клиента.

#### Структура файла

Файл начинается с заголовка `PG` (v1, little-endian). В заголовке лежат размеры/смещения секций:
- TOC (таблица файлов);
- Root Dir Table (корневая таблица директорий, `__d__` дерево);
- блок CRC.

После чтения заголовка проверяется `dir_hash` (SHA-256 по TOC + Root Dir Table) и CRC секций.

#### Ключ шифрования

Ключ строится из имени архива (без расширения):

```text
key_material = MD5( lower(archive_name) + "sha1" )
aes_key = first_8_bytes(key_material) repeated twice  # 16 байт
```

Алгоритм шифрования: **AES-128-ECB**.

#### TOC и дерево директорий

TOC и `__d__` - таблицы, хранятся в зашифрованном виде и расшифровываются AES-128-ECB.

`__d__` описывает содержимое директории:
- ссылки на поддиректории и файлы (индексы TOC);
- имена директорий;
- имена файлов.

Имена в `__d__` дополнительно XOR-обфусцированы (маска выводится из AES-ключа). Rust-код читает `__d__` лениво: при `list_dir()` расшифровывается и парсится только нужная директория, а не весь архив.

#### Чтение файлов

Для записи TOC берутся `offset`, `compressed_size`, `type`:

- `type = 1` — raw-данные (обычно директории или `__d__`).
- `type = 2` — payload сжат `zlib`, при чтении распаковывается;

`read_file()` читает и распаковывает только один запрошенный файл. `extract_all()` проходит по TOC и распаковывает всё.

### 2. Скрипты Python 2.7 (`.o` / `.pyo`)

В клиенте встречаются два формата байткода Python 2.7:

- `.pyo/.pyc` — обычный Python 2.7 pyc (`magic 03 F3 0D 0A` + mtime + marshal);
- `.o` — marshal без pyc-заголовка, при этом используется **игровая таблица опкодов** (не стандартная CPython 2.7).

Также есть файлы с префиксом `CS` (`client\tx_importer.o`, `common\lib\imputil.o`, `common\lib\struct.o`) — это не marshal, они пока не декомпилируются.

#### Карта опкодов

Для `.o` недостаточно просто «скормить» байты декомпилятору: номера опкодов отличаются от стандартного Python 2.7.

В `core/src/py27/opcode_map.json` лежит проверенная карта соответствий `game -> standard` (и обратная). Она собрана по эталонным данным клиента (`opcode.o` / `opcode.pyo`) и проверена на наборе скриптов.

#### Нормализация перед декомпиляцией

Декомпиляция делает нормализацию байткода:

1. Исходные байты читаются как marshal Python 2.7.
2. Для каждого `code object` (включая вложенные) берётся `co_code`.
3. Если это `.o` (game opcodes), байты опкодов ремапятся `game -> standard` по карте.
   - Аргументы инструкций не меняются.
   - Шаг по инструкциям: 1 байт или 3 байта (`HAVE_ARGUMENT = 90`).
4. В памяти собирается стандартный pyc: `magic + mtime(0) + marshal`.
5. Этот pyc передаётся в `pycdc`.

Для обычных `.pyo/.pyc` ремап не выполняется — байты отдаются как есть.

Нормализованный pyc создаётся в памяти, исходные файлы не переписываются.

#### Декомпиляция

Декомпиляция выполняется крейтом [`pycdc`](https://crates.io/crates/pycdc) (Rust). На выходе получается исходник Python и флаг `clean` (смог ли декомпилятор восстановить структуру без fallback-грязи).

## API ядра (текущее)

### `.pg`

- `PgArchive::open(path)` — открыть архив и прочитать TOC/корень.
- `archive.list_dir(path)` — ленивый список директории.
- `archive.read_file(path)` — прочитать один файл.
- `archive.extract_all(out_dir)` — распаковать архив целиком.

### Python 2.7

- `py27::marshal::load_script(bytes)` — разобрать marshal (`.o` или `.pyo`).
- `py27::marshal::normalize_to_pyc(bytes)` — привести к стандартному Py2.7 pyc.
- `py27::decompile::decompile_bytes(bytes)` — декомпилировать `.o/.pyo`.
- `py27::disasm::disassemble(...)` — дизассемблер (отладка/проверка).

## Сборка и запуск

Нужен Rust (`cargo`). Примеры ниже для PowerShell.

```powershell
$env:Path = [System.Environment]::GetEnvironmentVariable('Path','Machine') + ';' + [System.Environment]::GetEnvironmentVariable('Path','User')
cd C:\FromPC\reverse\RevOnline\core
cargo check
```

### Сборка WASM для web

WASM-обвязка лежит в ядре (`core/src/wasm_api.rs`, feature `wasm`), отдельного crate нет.

```powershell
cd C:\FromPC\reverse\RevOnline\core
npx --yes wasm-pack build --target web --out-dir ../web/src/wasm/pkg --release -- --no-default-features --features wasm,py27
```

После этого фронт (`web/`) использует пакет `web/src/wasm/pkg/`.

### Демо `.pg`

```powershell
cd C:\FromPC\reverse\RevOnline\core

# список директории внутри архива
cargo run --example pg_demo -- "C:\path\to\entities.pg" list client

# прочитать один файл
cargo run --example pg_demo -- "C:\path\to\entities.pg" read client\actor.o

# распаковать весь архив
cargo run --example pg_demo -- "C:\path\to\entities.pg" extract "C:\out\entities"
```

### Декомпиляция одного скрипта

```powershell
cd C:\FromPC\reverse\RevOnline\core
cargo run --release --example py_decompile -- "C:\path\to\client\account.o"
```

Формат вывода:
- первая строка: `# clean=true` или `# clean=false`
- дальше: декомпилированный исходник

### Массовая декомпиляция папки

```powershell
cd C:\FromPC\reverse\RevOnline
python tools\decompile_entities_rs.py `
  --input "C:\path\to\extracted\entities" `
  --output "C:\path\to\decompiled\entities" `
  --exe "core\target\release\examples\py_decompile.exe" `
  --jobs 6 `
  --timeout 300 `
  --log "C:\path\to\decompile.log"
```

Раннер запускает Rust-бинарник на каждый `.o/.pyo/.pyc`, сохраняет `.py` с тем же относительным путём, пишет лог и показывает прогресс. Таймаут задаётся на файл (для больших data-модулей лучше 300 секунд).

## Замер на реальных данных

Полный прогон по `entities` (4343 скриптовых файла, 6 воркеров, таймаут 300с):

- успешно: `4340`
- ошибки: `3` (ожидаемые `CS`-контейнеры, не marshal)
- таймауты: `0`
- общее время: **56.6 с** (wall clock)

Для ориентира: предыдущая Python-реализация на том же классе задачи занимала ~30–40 минут.

Самые тяжёлые файлы в прогоне:
- `client\data\item_data.o` — 51.10s
- `client\data\bonus_set_data.o` — 11.21s
- `client\data\fb_entity_data.o` — 10.62s
- `client\data\npc_model_client_data.o` — 7.73s
- `client\data\npc_data.o` — 6.66s

## Ограничения

- `.pg`: поддерживается только modern `ytgp` (type 1/2).
- `CS`-контейнеры (`tx_importer.o`, `imputil.o`, `struct.o`) не декомпилируются.
- Очень большие `*_data.o` могут декомпилироваться долго (десятки секунд) — это нормально, но нужен таймаут/фоновый режим в UI/CLI.
- Web-интерфейс и WASM-обвязка ещё не собраны (ядро уже подготовлено под это).
