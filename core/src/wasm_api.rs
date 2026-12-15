use std::cell::RefCell;
use std::collections::BTreeMap;

use serde::Serialize;
use wasm_bindgen::prelude::*;

use crate::pg::PgArchive;
use crate::vfs::PgVfs;
#[cfg(feature = "py27")]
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
struct VfsArchiveInfoDto {
    archive_index: usize,
    name: String,
    entries: usize,
}

#[derive(Serialize)]
struct VfsFileRefDto {
    archive_index: usize,
    offset: u32,
    size: u32,
}

#[derive(Serialize)]
struct VfsDirRefDto {
    archive_index: usize,
    offset: u32,
    size: u32,
}

fn err_to_js(e: impl std::fmt::Display) -> JsValue {
    JsValue::from_str(&e.to_string())
}

thread_local! {
    static VFS: RefCell<PgVfs> = RefCell::new(PgVfs::new());
    static VFS_DIR_ACC: RefCell<BTreeMap<String, DirEntryDto>> = RefCell::new(BTreeMap::new());
}

#[wasm_bindgen(start)]
pub fn wasm_start() {
    console_error_panic_hook::set_once();
}

#[cfg(feature = "py27")]
#[derive(Serialize)]
struct DecompileResultDto {
    source: String,
    clean: bool,
}

/// Decompile a Python 2.7 binary (.o/.pyo).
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
pub fn vfs_reset() {
    VFS.with(|slot| {
        if let Ok(mut g) = slot.try_borrow_mut() {
            *g = PgVfs::new();
        }
    });
    VFS_DIR_ACC.with(|slot| {
        if let Ok(mut g) = slot.try_borrow_mut() {
            g.clear();
        }
    });
}

#[wasm_bindgen]
pub fn vfs_add_archive_meta(name: String, header: &[u8], toc: &[u8]) -> Result<JsValue, JsValue> {
    let archive = PgArchive::from_header_and_toc(name, header, toc).map_err(err_to_js)?;
    let info = VfsArchiveInfoDto {
        archive_index: 0,
        name: archive.name().to_string(),
        entries: archive.entry_count(),
    };
    VFS.with(|slot| -> Result<JsValue, JsValue> {
        let mut vfs = slot
            .try_borrow_mut()
            .map_err(|_| JsValue::from_str("VFS borrow conflict"))?;
        let idx = vfs.add_archive(archive);
        let mut out = info;
        out.archive_index = idx;
        serde_wasm_bindgen::to_value(&out).map_err(err_to_js)
    })
}

#[wasm_bindgen]
pub fn vfs_archive_count() -> usize {
    VFS.with(|slot| slot.borrow().archive_count())
}

#[wasm_bindgen]
pub fn vfs_resolve_file(path: String) -> Result<JsValue, JsValue> {
    VFS.with(|slot| {
        let vfs = slot
            .try_borrow()
            .map_err(|_| JsValue::from_str("VFS borrow conflict"))?;
        let r = vfs
            .resolve_file(&path)
            .ok_or_else(|| JsValue::from_str(&format!("File not found in VFS: {path}")))?;
        serde_wasm_bindgen::to_value(&VfsFileRefDto {
            archive_index: r.archive_index,
            offset: r.offset,
            size: r.size,
        })
        .map_err(err_to_js)
    })
}

#[wasm_bindgen]
pub fn vfs_dir_refs(dir: String) -> Result<JsValue, JsValue> {
    VFS.with(|slot| {
        let vfs = slot
            .try_borrow()
            .map_err(|_| JsValue::from_str("VFS borrow conflict"))?;
        let refs = vfs.dir_refs(&dir);
        let dto: Vec<VfsDirRefDto> = refs
            .into_iter()
            .map(|r| VfsDirRefDto {
                archive_index: r.archive_index,
                offset: r.offset,
                size: r.size,
            })
            .collect();
        serde_wasm_bindgen::to_value(&dto).map_err(err_to_js)
    })
}

/// Start accumulating a merged directory listing.
#[wasm_bindgen]
pub fn vfs_dir_listing_begin() -> Result<(), JsValue> {
    VFS_DIR_ACC.with(|slot| {
        let mut acc = slot
            .try_borrow_mut()
            .map_err(|_| JsValue::from_str("VFS dir acc borrow conflict"))?;
        acc.clear();
        Ok(())
    })
}

/// Decode one archive directory listing chunk and merge into accumulator.
#[wasm_bindgen]
pub fn vfs_dir_listing_add_chunk(
    archive_index: usize,
    dir: String,
    raw: &[u8],
    entry_offset: u32,
) -> Result<(), JsValue> {
    let entries = VFS.with(|slot| -> Result<Vec<DirEntryDto>, JsValue> {
        let mut vfs = slot
            .try_borrow_mut()
            .map_err(|_| JsValue::from_str("VFS borrow conflict"))?;
        let chunks: Vec<(usize, &[u8], u32)> = vec![(archive_index, raw, entry_offset)];
        let merged = vfs.merge_dir_listings(&dir, &chunks).map_err(err_to_js)?;
        Ok(merged
            .into_iter()
            .map(|e| DirEntryDto {
                name: e.name,
                path: e.path,
                is_dir: e.is_dir,
                extension: e.extension,
                size: e.size,
            })
            .collect())
    })?;

    VFS_DIR_ACC.with(|slot| -> Result<(), JsValue> {
        let mut acc = slot
            .try_borrow_mut()
            .map_err(|_| JsValue::from_str("VFS dir acc borrow conflict"))?;
        for e in entries {
            let key = e.name.to_lowercase();
            match acc.get_mut(&key) {
                None => {
                    acc.insert(key, e);
                }
                Some(existing) => {
                    if e.is_dir {
                        existing.is_dir = true;
                        existing.extension.clear();
                    }
                    // first-seen wins for file metadata
                }
            }
        }
        Ok(())
    })
}

/// Finish and return merged directory listing.
#[wasm_bindgen]
pub fn vfs_dir_listing_finish() -> Result<JsValue, JsValue> {
    VFS_DIR_ACC.with(|slot| {
        let mut acc = slot
            .try_borrow_mut()
            .map_err(|_| JsValue::from_str("VFS dir acc borrow conflict"))?;
        let mut out: Vec<DirEntryDto> = std::mem::take(&mut *acc).into_values().collect();
        out.sort_by(|a, b| {
            if a.is_dir != b.is_dir {
                return if a.is_dir {
                    std::cmp::Ordering::Less
                } else {
                    std::cmp::Ordering::Greater
                };
            }
            a.name.to_lowercase().cmp(&b.name.to_lowercase())
        });
        serde_wasm_bindgen::to_value(&out).map_err(err_to_js)
    })
}

#[wasm_bindgen]
pub fn vfs_read_file_from_bytes(
    archive_index: usize,
    raw: &[u8],
    entry_offset: u32,
) -> Result<Vec<u8>, JsValue> {
    VFS.with(|slot| {
        let vfs = slot
            .try_borrow()
            .map_err(|_| JsValue::from_str("VFS borrow conflict"))?;
        vfs.read_file_from_entry_bytes(archive_index, raw, entry_offset)
            .map_err(err_to_js)
    })
}
