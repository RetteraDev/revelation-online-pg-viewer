use std::collections::BTreeMap;

use crate::pg::{DirEntry, PgArchive};
use crate::{RevError, Result};

#[derive(Debug, Clone, Copy)]
pub struct VfsFileRef {
    pub archive_index: usize,
    pub offset: u32,
    pub size: u32,
}

#[derive(Debug, Clone, Copy)]
pub struct VfsDirRef {
    pub archive_index: usize,
    pub offset: u32,
    pub size: u32,
}

#[derive(Default)]
pub struct PgVfs {
    archives: Vec<PgArchive>,
}

impl PgVfs {
    pub fn new() -> Self {
        Self { archives: Vec::new() }
    }

    pub fn add_archive(&mut self, archive: PgArchive) -> usize {
        let idx = self.archives.len();
        self.archives.push(archive);
        idx
    }

    pub fn archive_count(&self) -> usize {
        self.archives.len()
    }

    pub fn archive_name(&self, index: usize) -> Option<&str> {
        self.archives.get(index).map(|a| a.name())
    }

    /// Resolve a file by game-like rule: first match wins in archive order.
    pub fn resolve_file(&self, path: &str) -> Option<VfsFileRef> {
        for (archive_index, a) in self.archives.iter().enumerate() {
            if let Ok(r) = a.file_entry_range(path) {
                return Some(VfsFileRef {
                    archive_index,
                    offset: r.offset,
                    size: r.size,
                });
            }
        }
        None
    }

    /// Return all archive dir-listing refs for a directory (for merged listing).
    /// Archive order is preserved.
    pub fn dir_refs(&self, dir: &str) -> Vec<VfsDirRef> {
        let mut out = Vec::new();
        for (archive_index, a) in self.archives.iter().enumerate() {
            if let Ok(r) = a.dir_entry_range(dir) {
                out.push(VfsDirRef {
                    archive_index,
                    offset: r.offset,
                    size: r.size,
                });
            }
        }
        out
    }

    /// Decode and merge directory listings from multiple archives.
    /// `chunks` items are (archive_index, raw_entry_bytes, entry_offset).
    /// Merge rule: union by child name (case-insensitive key). First archive in input order wins
    /// for file metadata; directory flag becomes true if any source says dir.
    pub fn merge_dir_listings(
        &mut self,
        dir: &str,
        chunks: &[(usize, &[u8], u32)],
    ) -> Result<Vec<DirEntry>> {
        // name_lower -> (entry, first_archive_index)
        let mut map: BTreeMap<String, DirEntry> = BTreeMap::new();

        for (archive_index, raw, entry_offset) in chunks {
            let archive = self
                .archives
                .get_mut(*archive_index)
                .ok_or_else(|| RevError::format(format!("VFS: bad archive index {archive_index}")))?;
            let entries = archive.list_dir_from_entry_bytes(dir, raw, *entry_offset)?;
            for e in entries {
                let key = e.name.to_lowercase();
                match map.get_mut(&key) {
                    None => {
                        map.insert(key, e);
                    }
                    Some(existing) => {
                        // If any source reports a directory, keep it as directory.
                        if e.is_dir {
                            existing.is_dir = true;
                            existing.extension.clear();
                        }
                        // Keep first-seen metadata otherwise (game-like first-hit precedence).
                    }
                }
            }
        }

        let mut out: Vec<DirEntry> = map.into_values().collect();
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
        Ok(out)
    }

    pub fn read_file_from_entry_bytes(
        &self,
        archive_index: usize,
        raw: &[u8],
        entry_offset: u32,
    ) -> Result<Vec<u8>> {
        let archive = self
            .archives
            .get(archive_index)
            .ok_or_else(|| RevError::format(format!("VFS: bad archive index {archive_index}")))?;
        archive.read_file_from_entry_bytes(raw, entry_offset)
    }
}
