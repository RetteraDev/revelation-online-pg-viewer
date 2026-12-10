use std::cell::RefCell;

use serde::Serialize;
use wasm_bindgen::prelude::*;

use crate::pg::PgArchive;
use crate::py27;

#[derive(Serialize)]
struct DirEntryDto {
    name: String,
    path: String,
    is_dir: bool,
    extension: String,
    size: u32,
}

#[derive(Serialize)]
struct ArchiveInfoDto {
    name: String,
    entries: usize,
}

#[derive(Serialize)]
struct RangeDto {
    offset: u32,
    size: u32,
}

thread_local! {
    static ARCHIVE: RefCell<Option<PgArchive>> = const { RefCell::new(None) };
}

fn err_to_js(e: impl std::fmt::Display) -> JsValue {
    JsValue::from_str(&e.to_string())
}

#[wasm_bindgen(start)]
pub fn wasm_start() {
    console_error_panic_hook::set_once();
}

/// Открыть архив по header + TOC (без загрузки всего файла в память).
#[wasm_bindgen]
pub fn open_archive_meta(name: String, header: &[u8], toc: &[u8]) -> Result<JsValue, JsValue> {
    let archive = PgArchive::from_header_and_toc(name, header, toc).map_err(err_to_js)?;
    let info = ArchiveInfoDto {
        name: archive.name().to_string(),
        entries: archive.entry_count(),
    };
    ARCHIVE.with(|slot| -> Result<(), JsValue> {
        *slot
            .try_borrow_mut()
            .map_err(|_| JsValue::from_str("Внутренняя ошибка: архив занят"))? = Some(archive);
        Ok(())
    })?;
    serde_wasm_bindgen::to_value(&info).map_err(err_to_js)
}

#[wasm_bindgen]
pub fn get_dir_entry_range(path: String) -> Result<JsValue, JsValue> {
    ARCHIVE.with(|slot| {
        let borrow = slot
            .try_borrow_mut()
            .map_err(|_| JsValue::from_str("Внутренняя ошибка: архив занят"))?;
        let archive = borrow.as_ref().ok_or_else(|| JsValue::from_str("Архив не открыт"))?;
        let r = archive.dir_entry_range(&path).map_err(err_to_js)?;
        serde_wasm_bindgen::to_value(&RangeDto { offset: r.offset, size: r.size }).map_err(err_to_js)
    })
}

#[wasm_bindgen]
pub fn list_dir_from_bytes(path: String, raw: &[u8], entry_offset: u32) -> Result<JsValue, JsValue> {
    ARCHIVE.with(|slot| {
        let mut borrow = slot
            .try_borrow_mut()
            .map_err(|_| JsValue::from_str("Внутренняя ошибка: архив занят"))?;
        let archive = borrow.as_mut().ok_or_else(|| JsValue::from_str("Архив не открыт"))?;
        let entries = archive
            .list_dir_from_entry_bytes(&path, raw, entry_offset)
            .map_err(err_to_js)?;
        let dto: Vec<DirEntryDto> = entries
            .into_iter()
            .map(|e| DirEntryDto {
                name: e.name,
                path: e.path,
                is_dir: e.is_dir,
                extension: e.extension,
                size: e.size,
            })
            .collect();
        serde_wasm_bindgen::to_value(&dto).map_err(err_to_js)
    })
}

#[wasm_bindgen]
pub fn get_file_entry_range(path: String) -> Result<JsValue, JsValue> {
    ARCHIVE.with(|slot| {
        let borrow = slot
            .try_borrow_mut()
            .map_err(|_| JsValue::from_str("Внутренняя ошибка: архив занят"))?;
        let archive = borrow.as_ref().ok_or_else(|| JsValue::from_str("Архив не открыт"))?;
        let r = archive.file_entry_range(&path).map_err(err_to_js)?;
        serde_wasm_bindgen::to_value(&RangeDto { offset: r.offset, size: r.size }).map_err(err_to_js)
    })
}

#[wasm_bindgen]
pub fn read_file_from_bytes(raw: &[u8], entry_offset: u32) -> Result<Vec<u8>, JsValue> {
    ARCHIVE.with(|slot| {
        let borrow = slot
            .try_borrow_mut()
            .map_err(|_| JsValue::from_str("Внутренняя ошибка: архив занят"))?;
        let archive = borrow.as_ref().ok_or_else(|| JsValue::from_str("Архив не открыт"))?;
        archive.read_file_from_entry_bytes(raw, entry_offset).map_err(err_to_js)
    })
}

#[cfg(feature = "py27")]
#[derive(Serialize)]
struct DecompileResultDto {
    source: String,
    clean: bool,
}

/// Декомпилирует байты скрипта (.o/.pyo).
#[cfg(feature = "py27")]
#[wasm_bindgen]
pub fn decompile_script(bytes: &[u8]) -> Result<JsValue, JsValue> {
    let result = py27::decompile::decompile_bytes(bytes).map_err(err_to_js)?;
    serde_wasm_bindgen::to_value(&DecompileResultDto {
        source: result.source,
        clean: result.clean,
    })
    .map_err(err_to_js)
}

#[wasm_bindgen]
pub fn close_archive() {
    ARCHIVE.with(|slot| {
        if let Ok(mut g) = slot.try_borrow_mut() {
            *g = None;
        }
    });
}
