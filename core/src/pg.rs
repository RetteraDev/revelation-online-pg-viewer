use aes::cipher::{generic_array::GenericArray, BlockDecrypt, BlockEncrypt, KeyInit};
use aes::Aes128;
use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

use crate::{io_err, write_file_bytes, Result, RevError};

const MAGIC_YTGP: u32 = 0x7067_7479; // "ytgp"
const MAGIC_BGGB: u32 = 0x6267_6732; // "2ggb" (LE)

const COUNT_XOR_YTGP: u32 = 0x2014_1203;
const TOC_XOR_YTGP: u32 = 0x6F61_A5EA;
const COUNT_XOR_BGGB: u32 = 0x2725_2421;
const TOC_XOR_BGGB: u32 = 0x3B34_3432;

const TYPE_OBFUSCATION: u32 = 0xCFFE_FABB;
const PER_FILE_HEADER: usize = 24;
const HASH_SUFFIX: &str = "sha1";
const DIR_MARKER: &str = "__d__";

// AES-128 key (from tianyu.exe / bootloader) - same for both known formats.
const AES_KEY: [u8; 16] = [
    0x51, 0x04, 0xCF, 0x12, 0x17, 0x97, 0xCB, 0xCE,
    0xD6, 0x33, 0xA1, 0x90, 0xD4, 0xFF, 0xF4, 0xBF,
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PgFormat {
    Ytgp,
    Bggb,
}

#[derive(Debug, Clone, Copy)]
struct TocEntry {
    a: u32,
    b: u32,
    offset: u32,
    size: u32,
}

impl TocEntry {
    fn key(self) -> (u32, u32) {
        (self.a, self.b)
    }
}

#[derive(Debug, Clone)]
pub struct DirEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub extension: String,
    pub size: u32,
}

#[derive(Debug, Clone, Copy, Default)]
pub struct ExtractReport {
    pub files: usize,
    pub dirs: usize,
    pub errors: usize,
}

#[derive(Debug, Clone, Copy, Default)]
pub struct PackReport {
    pub files: usize,
    pub dirs: usize,
}

enum Source {
    File { path: PathBuf, file: File },
    Memory { bytes: Vec<u8> },
    None,
}

pub struct PgArchive {
    name: String,
    source: Source,
    format: PgFormat,
    toc_offset: u64,
    entries: Vec<TocEntry>,
    key_index: HashMap<(u32, u32), usize>,
}

#[derive(Debug, Clone, Copy)]
pub struct ByteRange {
    pub offset: u32,
    pub size: u32,
}

impl PgArchive {
    pub fn open(path: impl AsRef<Path>) -> Result<Self> {
        let path = path.as_ref().to_path_buf();
        let name = path
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("archive.pg")
            .to_string();
        let mut file = File::open(&path).map_err(|e| io_err(&path, e))?;

        let mut header = [0u8; 12];
        file.read_exact(&mut header).map_err(|e| io_err(&path, e))?;
        let (format, count, toc_offset) = parse_header(&header)?;
        let toc_len = count
            .checked_mul(16)
            .ok_or_else(|| RevError::format("PG: overflow TOC size"))?;

        file.seek(SeekFrom::Start(toc_offset))
            .map_err(|e| io_err(&path, e))?;
        let mut toc_raw = vec![0u8; toc_len];
        file.read_exact(&mut toc_raw).map_err(|e| io_err(&path, e))?;

        let (entries, key_index) = parse_toc(format, toc_offset as u32, &toc_raw, count)?;
        Ok(Self {
            name,
            source: Source::File { path, file },
            format,
            toc_offset,
            entries,
            key_index,
        })
    }

    pub fn from_bytes(name: impl Into<String>, bytes: Vec<u8>) -> Result<Self> {
        let name = name.into();
        if bytes.len() < 12 {
            return Err(RevError::format("PG: file is too small"));
        }
        let mut header = [0u8; 12];
        header.copy_from_slice(&bytes[..12]);
        let (format, count, toc_offset) = parse_header(&header)?;

        let start = toc_offset as usize;
        let end = start
            .checked_add(count * 16)
            .ok_or_else(|| RevError::format("PG: TOC range overflow"))?;
        if end > bytes.len() {
            return Err(RevError::format("PG: TOC is outside file bounds"));
        }
        let toc_raw = &bytes[start..end];
        let (entries, key_index) = parse_toc(format, toc_offset as u32, toc_raw, count)?;

        Ok(Self {
            name,
            source: Source::Memory { bytes },
            format,
            toc_offset,
            entries,
            key_index,
        })
    }

    pub fn from_header_and_toc(name: impl Into<String>, header: &[u8], toc_raw: &[u8]) -> Result<Self> {
        let name = name.into();
        if header.len() < 12 {
            return Err(RevError::format("PG: header is too short"));
        }
        let mut h = [0u8; 12];
        h.copy_from_slice(&header[..12]);
        let (format, count, toc_offset) = parse_header(&h)?;
        let (entries, key_index) = parse_toc(format, toc_offset as u32, toc_raw, count)?;
        Ok(Self {
            name,
            source: Source::None,
            format,
            toc_offset,
            entries,
            key_index,
        })
    }

    pub fn dir_entry_range(&self, dir: &str) -> Result<ByteRange> {
        let dir = normalize_dir(dir);
        let listing_path = if dir.is_empty() {
            DIR_MARKER.to_string()
        } else {
            format!("{dir}\\{DIR_MARKER}")
        };
        self.entry_range_by_path(&listing_path)
    }

    pub fn file_entry_range(&self, path: &str) -> Result<ByteRange> {
        let rel = normalize_file_path(path);
        self.entry_range_by_path(&rel)
    }

    fn entry_range_by_path(&self, path: &str) -> Result<ByteRange> {
        let idx = self
            .find_index(path)
            .ok_or_else(|| RevError::format(format!("Entry not found in archive: {path}")))?;
        let e = self
            .entries
            .get(idx)
            .ok_or_else(|| RevError::format("TOC index out of bounds"))?;
        Ok(ByteRange { offset: e.offset, size: e.size })
    }

    pub fn list_dir_from_entry_bytes(&mut self, dir: &str, raw: &[u8], entry_offset: u32) -> Result<Vec<DirEntry>> {
        let dir = normalize_dir(dir);
        let data = self.decode_entry_bytes(entry_offset, raw)?;
        let names = decode_directory_listing(self.format, &data)?;
        self.build_dir_entries(&dir, names)
    }

    pub fn read_file_from_entry_bytes(&self, raw: &[u8], entry_offset: u32) -> Result<Vec<u8>> {
        self.decode_entry_bytes(entry_offset, raw)
    }

    fn build_dir_entries(&self, dir: &str, names: Vec<String>) -> Result<Vec<DirEntry>> {
        let mut out = Vec::with_capacity(names.len());
        for name in names {
            let child_path = join_path(dir, &name);
            if let Some(idx) = self.find_index(&child_path) {
                let e = self.entries[idx];
                out.push(DirEntry {
                    extension: extension_of(&name),
                    name,
                    path: child_path,
                    is_dir: false,
                    size: e.size,
                });
                continue;
            }
            let marker = format!("{child_path}\\{DIR_MARKER}");
            if let Some(idx) = self.find_index(&marker) {
                let e = self.entries[idx];
                out.push(DirEntry {
                    extension: String::new(),
                    name,
                    path: child_path,
                    is_dir: true,
                    size: e.size,
                });
                continue;
            }
        }
        out.sort_by(|a, b| {
            if a.is_dir != b.is_dir {
                return if a.is_dir { std::cmp::Ordering::Less } else { std::cmp::Ordering::Greater };
            }
            a.name.to_lowercase().cmp(&b.name.to_lowercase())
        });
        Ok(out)
    }

    fn decode_entry_bytes(&self, offset: u32, raw: &[u8]) -> Result<Vec<u8>> {
        if raw.len() < PER_FILE_HEADER {
            return Err(RevError::format("Entry record is too small"));
        }
        let mut header = [0u8; PER_FILE_HEADER];
        header.copy_from_slice(&raw[..PER_FILE_HEADER]);
        let payload = &raw[PER_FILE_HEADER..];
        let ctype = file_type(offset, &header);
        decode_payload(ctype, payload)
    }

    pub fn name(&self) -> &str {
        &self.name
    }

    pub fn entry_count(&self) -> usize {
        self.entries.len()
    }

    pub fn list_dir(&mut self, dir: &str) -> Result<Vec<DirEntry>> {
        let dir = normalize_dir(dir);
        let names = self.read_dir_listing(&dir)?;
        self.build_dir_entries(&dir, names)
    }


    /// Public helper: compute TOC key for a normalized archive path.
    pub fn key_for_path(path: &str) -> (u32, u32) {
        resource_key(path)
    }

    /// Returns true if a TOC key exists in this archive.
    pub fn has_key(&self, key: (u32, u32)) -> bool {
        self.key_index.contains_key(&key)
    }

    /// Returns (offset,size) for a TOC key if present.
    pub fn entry_info_by_key(&self, key: (u32, u32)) -> Option<(u32, u32)> {
        let idx = *self.key_index.get(&key)?;
        let e = self.entries.get(idx)?;
        Some((e.offset, e.size))
    }

    /// Iterate all TOC keys.
    pub fn toc_keys(&self) -> impl Iterator<Item = (u32, u32)> + '_ {
        self.entries.iter().map(|e| e.key())
    }

    pub fn read_file(&mut self, path: &str) -> Result<Vec<u8>> {
        let rel = normalize_file_path(path);
        let idx = self
            .find_index(&rel)
            .ok_or_else(|| RevError::format(format!("File not found in archive: {rel}")))?;
        self.read_entry_by_index(idx)
    }

    pub fn extract_all(&mut self, out_dir: impl AsRef<Path>) -> Result<ExtractReport> {
        let out_dir = out_dir.as_ref();
        std::fs::create_dir_all(out_dir).map_err(|e| io_err(out_dir, e))?;

        let mut report = ExtractReport::default();
        let mut stack: Vec<String> = vec![String::new()];
        let mut seen: HashSet<String> = HashSet::new();
        seen.insert(String::new());

        while let Some(dir) = stack.pop() {
            let names = match self.read_dir_listing(&dir) {
                Ok(v) => v,
                Err(_) => continue,
            };

            if !dir.is_empty() {
                let fs_dir = out_dir.join(to_fs_rel(&dir));
                if std::fs::create_dir_all(&fs_dir).is_ok() {
                    report.dirs += 1;
                }
            }

            for name in names {
                let rel = join_path(&dir, &name);
                if let Some(file_idx) = self.find_index(&rel) {
                    match self.read_entry_by_index(file_idx) {
                        Ok(bytes) => {
                            let out_path = out_dir.join(to_fs_rel(&rel));
                            if write_file_bytes(&out_path, &bytes).is_ok() {
                                report.files += 1;
                            } else {
                                report.errors += 1;
                            }
                        }
                        Err(_) => report.errors += 1,
                    }
                    continue;
                }

                let marker = format!("{rel}\\{DIR_MARKER}");
                if self.find_index(&marker).is_some() && seen.insert(rel.clone()) {
                    stack.push(rel);
                }
            }
        }

        Ok(report)
    }

    fn find_index(&self, path: &str) -> Option<usize> {
        let key = resource_key(path);
        self.key_index.get(&key).copied()
    }

    fn read_dir_listing(&mut self, dir: &str) -> Result<Vec<String>> {
        let listing_path = if dir.is_empty() {
            DIR_MARKER.to_string()
        } else {
            format!("{dir}\\{DIR_MARKER}")
        };
        let idx = self.find_index(&listing_path).ok_or_else(|| {
            RevError::format(format!("Directory listing not found: {listing_path}"))
        })?;
        let data = self.read_entry_by_index(idx)?;
        decode_directory_listing(self.format, &data)
    }

    fn read_entry_by_index(&mut self, idx: usize) -> Result<Vec<u8>> {
        let e = *self
            .entries
            .get(idx)
            .ok_or_else(|| RevError::format("TOC index out of bounds"))?;

        if (e.size as usize) < PER_FILE_HEADER {
            return Err(RevError::format("Entry record is too small"));
        }

        let raw = self.read_at(e.offset as usize, e.size as usize)?;
        let mut header = [0u8; PER_FILE_HEADER];
        header.copy_from_slice(&raw[..PER_FILE_HEADER]);
        let payload = &raw[PER_FILE_HEADER..];

        let ctype = file_type(e.offset, &header);
        decode_payload(ctype, payload)
    }

    fn read_at(&mut self, offset: usize, len: usize) -> Result<Vec<u8>> {
        match &mut self.source {
            Source::Memory { bytes } => {
                let end = offset
                    .checked_add(len)
                    .ok_or_else(|| RevError::format("PG: offset overflow"))?;
                if end > bytes.len() {
                    return Err(RevError::format("PG: read outside file bounds"));
                }
                Ok(bytes[offset..end].to_vec())
            }
            Source::File { path, file } => {
                file.seek(SeekFrom::Start(offset as u64))
                    .map_err(|err| io_err(path.as_path(), err))?;
                let mut buf = vec![0u8; len];
                file.read_exact(&mut buf)
                    .map_err(|err| io_err(path.as_path(), err))?;
                Ok(buf)
            }
            Source::None => Err(RevError::format("PG: archive has metadata only (no payload source)")),
        }
    }
}

fn parse_header(header: &[u8; 12]) -> Result<(PgFormat, usize, u64)> {
    let magic = u32::from_le_bytes(header[0..4].try_into().unwrap());
    let count_xor = u32::from_le_bytes(header[4..8].try_into().unwrap());
    let toc_xor = u32::from_le_bytes(header[8..12].try_into().unwrap());
    let (format, count_mask, toc_mask) = match magic {
        MAGIC_YTGP => (PgFormat::Ytgp, COUNT_XOR_YTGP, TOC_XOR_YTGP),
        MAGIC_BGGB => (PgFormat::Bggb, COUNT_XOR_BGGB, TOC_XOR_BGGB),
        _ => {
            return Err(RevError::format(format!(
                "Unsupported PG magic: 0x{magic:08X} (expected ytgp/2ggb)"
            )))
        }
    };
    let count = (count_xor ^ count_mask) as usize;
    let toc_offset = (toc_xor ^ toc_mask) as u64;
    Ok((format, count, toc_offset))
}

fn parse_toc(
    format: PgFormat,
    toc_offset: u32,
    toc_raw: &[u8],
    count: usize,
) -> Result<(Vec<TocEntry>, HashMap<(u32, u32), usize>)> {
    let toc_plain = decrypt_toc(format, toc_offset, toc_raw)?;
    let mut entries = Vec::with_capacity(count);
    for i in 0..count {
        let p = i * 16;
        if p + 16 > toc_plain.len() {
            return Err(RevError::format("PG: TOC is truncated"));
        }
        entries.push(TocEntry {
            a: u32::from_le_bytes(toc_plain[p..p + 4].try_into().unwrap()),
            b: u32::from_le_bytes(toc_plain[p + 4..p + 8].try_into().unwrap()),
            offset: u32::from_le_bytes(toc_plain[p + 8..p + 12].try_into().unwrap()),
            size: u32::from_le_bytes(toc_plain[p + 12..p + 16].try_into().unwrap()),
        });
    }

    let mut key_index = HashMap::with_capacity(entries.len());
    for (i, e) in entries.iter().enumerate() {
        key_index.entry(e.key()).or_insert(i);
    }
    Ok((entries, key_index))
}

fn decrypt_toc(format: PgFormat, toc_offset: u32, data: &[u8]) -> Result<Vec<u8>> {
    match format {
        PgFormat::Ytgp => aes128_ecb_decrypt(&AES_KEY, data),
        PgFormat::Bggb => Ok(decrypt_bggb_blocks(toc_offset, data)),
    }
}

fn decrypt_bggb_blocks(mut offset: u32, data: &[u8]) -> Vec<u8> {
    // Matches bootloader sub_459B30 for magic 0x62676732 ("2ggb"):
    // dword0 ^= offset ^ 0x5953565D; dword1 unchanged;
    // dword2 ^= offset ^ 0x6663696E; dword3 ^= offset ^ 0x7B7D757D; offset += 16
    let mut out = data.to_vec();
    for chunk in out.chunks_mut(16) {
        if chunk.len() < 16 {
            break;
        }
        let d0 = u32::from_le_bytes(chunk[0..4].try_into().unwrap()) ^ offset ^ 0x5953_565D;
        let d1 = u32::from_le_bytes(chunk[4..8].try_into().unwrap());
        let d2 = u32::from_le_bytes(chunk[8..12].try_into().unwrap()) ^ offset ^ 0x6663_696E;
        let d3 = u32::from_le_bytes(chunk[12..16].try_into().unwrap()) ^ offset ^ 0x7B7D_757D;
        chunk[0..4].copy_from_slice(&d0.to_le_bytes());
        chunk[4..8].copy_from_slice(&d1.to_le_bytes());
        chunk[8..12].copy_from_slice(&d2.to_le_bytes());
        chunk[12..16].copy_from_slice(&d3.to_le_bytes());
        offset = offset.wrapping_add(16);
    }
    out
}

fn file_type(offset: u32, header: &[u8; PER_FILE_HEADER]) -> u8 {
    let enc = u32::from_le_bytes(header[16..20].try_into().unwrap());
    (((offset ^ enc ^ TYPE_OBFUSCATION) >> 24) & 0xFF) as u8
}

fn decode_payload(ctype: u8, payload: &[u8]) -> Result<Vec<u8>> {
    match ctype {
        0 => decode_type0(payload),
        1 => Ok(payload.to_vec()),
        2 => {
            if payload.len() < 4 {
                return Err(RevError::format("type2: payload too small"));
            }
            let out_size = u32::from_le_bytes(payload[0..4].try_into().unwrap()) as usize;
            lz4_modified_decompress(&payload[4..], out_size)
        }
        _ => Err(RevError::format(format!("Unsupported entry type: {ctype}"))),
    }
}

fn decode_type0(payload: &[u8]) -> Result<Vec<u8>> {
    // Observed in bootloader sub_457F80 (case 0):
    // payload starts with u32 inner magic, followed by compressed blob.
    if payload.len() < 8 {
        return Err(RevError::format("type0: payload too small"));
    }
    let magic = u32::from_le_bytes(payload[0..4].try_into().unwrap());
    let blob = &payload[4..];
    match magic {
        0x5A5A_5A5A => {
            // sub_463550: [u32 out_size][compressed...]
            if blob.len() < 4 {
                return Err(RevError::format("type0/5A5A5A5A: missing output size"));
            }
            let out_size = u32::from_le_bytes(blob[0..4].try_into().unwrap()) as usize;
            lzo1x_decompress(&blob[4..], out_size)
        }
        0x3434_5634 => {
            // sub_4637C0: plain LZ4 block, [u32 out_size][compressed...]
            if blob.len() < 4 {
                return Err(RevError::format("type0/34345634: missing output size"));
            }
            let out_size = u32::from_le_bytes(blob[0..4].try_into().unwrap()) as usize;
            lz4_plain_decompress(&blob[4..], out_size)
        }
        _ => Err(RevError::format(format!(
            "type0: unsupported inner magic 0x{magic:08X}"
        ))),
    }
}

fn resource_key(path: &str) -> (u32, u32) {
    let mut s = String::with_capacity(path.len() + HASH_SUFFIX.len());
    for ch in path.chars() {
        for lc in ch.to_lowercase() {
            s.push(lc);
        }
    }
    s.push_str(HASH_SUFFIX);

    let digest = md5::compute(s.as_bytes());
    let b = digest.0;
    let a = u32::from_le_bytes([b[0], b[1], b[2], b[3]]);
    let b2 = u32::from_le_bytes([b[4], b[5], b[6], b[7]]);
    (a, b2)
}

fn aes128_ecb_decrypt(key: &[u8; 16], data: &[u8]) -> Result<Vec<u8>> {
    if data.len() % 16 != 0 {
        return Err(RevError::format("AES: data length is not a multiple of 16"));
    }
    let cipher = Aes128::new(GenericArray::from_slice(key));
    let mut out = data.to_vec();
    for chunk in out.chunks_mut(16) {
        let mut block = GenericArray::clone_from_slice(chunk);
        cipher.decrypt_block(&mut block);
        chunk.copy_from_slice(&block);
    }
    Ok(out)
}

fn aes128_ecb_encrypt(key: &[u8; 16], data: &[u8]) -> Result<Vec<u8>> {
    if data.len() % 16 != 0 {
        return Err(RevError::format("AES encrypt: data length is not a multiple of 16"));
    }
    let cipher = Aes128::new(GenericArray::from_slice(key));
    let mut out = data.to_vec();
    for chunk in out.chunks_mut(16) {
        let mut block = GenericArray::clone_from_slice(chunk);
        cipher.encrypt_block(&mut block);
        chunk.copy_from_slice(&block);
    }
    Ok(out)
}

fn decode_directory_listing(format: PgFormat, data: &[u8]) -> Result<Vec<String>> {
    if data.is_empty() {
        return Ok(Vec::new());
    }

    // Primary path: ytgp listings are AES-ECB encrypted with the archive key.
    // Also try AES when data is block-aligned (some variants may use it).
    if data.len() % 16 == 0 {
        if let Ok(plain) = aes128_ecb_decrypt(&AES_KEY, data) {
            let names = parse_dir_names(&plain);
            if !names.is_empty() || plain.iter().all(|b| *b == 0 || *b == b'\n' || *b == b'\r') {
                return Ok(names);
            }
        }
        // BGGB fallback: XOR-decoded blocks (same scheme as TOC/index records).
        if format == PgFormat::Bggb {
            let plain = decrypt_bggb_blocks(0, data);
            let names = parse_dir_names(&plain);
            if !names.is_empty() {
                return Ok(names);
            }
        }
    }

    // Fallback: plain text listing.
    let names = parse_dir_names(data);
    if !names.is_empty() {
        return Ok(names);
    }
    Err(RevError::format(format!(
        "Directory listing has unsupported encoding ({} bytes)",
        data.len()
    )))
}

fn parse_dir_names(plain: &[u8]) -> Vec<String> {
    let mut names = Vec::new();
    for chunk in plain.split(|b| *b == b'\n') {
        let mut start = 0usize;
        let mut end = chunk.len();
        while start < end && (chunk[start] <= 0x20 || chunk[start] == 0x7f) {
            start += 1;
        }
        while end > start && (chunk[end - 1] <= 0x20 || chunk[end - 1] == 0x7f) {
            end -= 1;
        }
        let chunk = &chunk[start..end];
        if chunk.is_empty() {
            continue;
        }
        if chunk.iter().any(|b| *b < 0x20) {
            continue;
        }
        let name = String::from_utf8_lossy(chunk).to_string();
        if name.is_empty() || name == "." || name == ".." || name.len() > 255 {
            continue;
        }
        names.push(name);
    }
    names
}

// Plain LZ4 block decompressor (matches bootloader sub_4637C0, magic 0x34345634 in type0).
fn lz4_plain_decompress(src: &[u8], out_size: usize) -> Result<Vec<u8>> {
    let mut ip: usize = 0;
    let mut out: Vec<u8> = Vec::with_capacity(out_size);
    if out_size == 0 {
        return Ok(out);
    }
    while out.len() < out_size {
        if ip >= src.len() {
            return Err(RevError::format("LZ4: truncated token"));
        }
        let token = src[ip];
        ip += 1;
        let mut lit_len = (token >> 4) as usize;
        if lit_len == 15 {
            loop {
                if ip >= src.len() { return Err(RevError::format("LZ4: truncated literal length")); }
                let v = src[ip]; ip += 1;
                lit_len += v as usize;
                if v != 255 { break; }
            }
        }

        if ip + lit_len > src.len() || out.len() + lit_len > out_size {
            // last literals
            if ip + lit_len == src.len() && out.len() + lit_len == out_size {
                out.extend_from_slice(&src[ip..ip + lit_len]);
                return Ok(out);
            }
            return Err(RevError::format("LZ4: literal out of bounds"));
        }
        out.extend_from_slice(&src[ip..ip + lit_len]);
        ip += lit_len;
        if out.len() == out_size { break; }

        if ip + 2 > src.len() { return Err(RevError::format("LZ4: truncated offset")); }
        let offset = (src[ip] as usize) | ((src[ip + 1] as usize) << 8);
        ip += 2;
        if offset == 0 || offset > out.len() { return Err(RevError::format("LZ4: invalid offset")); }

        let mut match_len = (token & 0x0F) as usize;
        if match_len == 15 {
            loop {
                if ip >= src.len() { return Err(RevError::format("LZ4: truncated match length")); }
                let v = src[ip]; ip += 1;
                match_len += v as usize;
                if v != 255 { break; }
            }
        }
        match_len += 4;
        if out.len() + match_len > out_size { return Err(RevError::format("LZ4: match out of bounds")); }
        let start = out.len() - offset;
        for i in 0..match_len {
            let b = out[start + i];
            out.push(b);
        }
    }
    if out.len() != out_size {
        return Err(RevError::format(format!("LZ4: size mismatch (expected {out_size}, got {})", out.len())));
    }
    Ok(out)
}

// LZO1X-like decompressor (matches bootloader sub_463550, magic 0x5A5A5A5A in type0).
// Faithful to the decompiled control flow (LZO1X family).
fn lzo1x_decompress(src: &[u8], out_size: usize) -> Result<Vec<u8>> {
    let mut ip: usize = 0;
    let mut op: usize = 0;
    let mut out = vec![0u8; out_size];
    if out_size == 0 { return Ok(out); }
    if src.is_empty() { return Err(RevError::format("LZO: empty input")); }

    let mut t = src[ip] as usize; ip += 1;

    if t > 17 {
        t -= 17;
        if t < 4 {
            // literal then M1
            if ip + t > src.len() || op + t > out.len() { return Err(RevError::format("LZO: OOB")); }
            out[op..op+t].copy_from_slice(&src[ip..ip+t]); ip += t; op += t;
            if ip >= src.len() { return Err(RevError::format("LZO: trunc")); }
            t = src[ip] as usize; ip += 1;
            if t < 16 {
                let m_pos = op - 1 - (t >> 2) - ((src.get(ip).copied().ok_or_else(|| RevError::format("LZO: trunc"))? as usize) << 2);
                ip += 1;
                if m_pos + 3 > op { /* allow overlap copy below */ }
                for i in 0..3 { let b = out[m_pos+i]; out[op] = b; op += 1; }
                let lit = (src.get(ip-2).copied().unwrap_or(0) as usize) & 3;
                if ip + lit > src.len() || op + lit > out.len() { return Err(RevError::format("LZO: OOB")); }
                out[op..op+lit].copy_from_slice(&src[ip..ip+lit]); ip += lit; op += lit;
                if ip >= src.len() { return lzo_finish(out, op, out_size); }
                t = src[ip] as usize; ip += 1;
            }
            // fall through to main loop
        } else {
            if ip + t > src.len() || op + t > out.len() { return Err(RevError::format("LZO: OOB")); }
            out[op..op+t].copy_from_slice(&src[ip..ip+t]); ip += t; op += t;
            if ip >= src.len() { return lzo_finish(out, op, out_size); }
            t = src[ip] as usize; ip += 1;
            if t < 16 {
                let m_pos = op - 0x801 - (t >> 2) - ((src.get(ip).copied().ok_or_else(|| RevError::format("LZO: trunc"))? as usize) << 2);
                ip += 1;
                for i in 0..3 { let b = out[m_pos+i]; out[op] = b; op += 1; }
                let lit = (src.get(ip-2).copied().unwrap_or(0) as usize) & 3;
                if ip + lit > src.len() || op + lit > out.len() { return Err(RevError::format("LZO: OOB")); }
                out[op..op+lit].copy_from_slice(&src[ip..ip+lit]); ip += lit; op += lit;
                if ip >= src.len() { return lzo_finish(out, op, out_size); }
                t = src[ip] as usize; ip += 1;
            }
        }
    }

    loop {
        if t >= 64 {
            let m_pos = op - 1 - ((t >> 2) & 7) - ((src.get(ip).copied().ok_or_else(|| RevError::format("LZO: trunc"))? as usize) << 3);
            ip += 1;
            let m_len = (t >> 5) - 1 + 2;
            lzo_copy_out(&mut out, op, m_pos, m_len)?; op += m_len;
            t = (src.get(ip-2).copied().unwrap_or(0) as usize) & 3;
        } else if t >= 32 {
            let mut m_len = t & 31;
            if m_len == 0 {
                while ip < src.len() && src[ip] == 0 { m_len += 255; ip += 1; }
                if ip >= src.len() { return Err(RevError::format("LZO: trunc")); }
                m_len += 31 + src[ip] as usize; ip += 1;
            }
            if ip + 2 > src.len() { return Err(RevError::format("LZO: trunc")); }
            let off = (src[ip] as usize) | ((src[ip+1] as usize) << 8);
            ip += 2;
            let m_pos = op - 1 - (off >> 2);
            let m_len = m_len + 2;
            lzo_copy_out(&mut out, op, m_pos, m_len)?; op += m_len;
            t = (src.get(ip-2).copied().unwrap_or(0) as usize) & 3;
        } else if t >= 16 {
            let mut m_len = t & 7;
            if m_len == 0 {
                while ip < src.len() && src[ip] == 0 { m_len += 255; ip += 1; }
                if ip >= src.len() { return Err(RevError::format("LZO: trunc")); }
                m_len += 7 + src[ip] as usize; ip += 1;
            }
            if ip + 2 > src.len() { return Err(RevError::format("LZO: trunc")); }
            let off = (src[ip] as usize) | ((src[ip+1] as usize) << 8);
            ip += 2;
            let m_pos_raw = op - ((t & 8) << 11);
            let m_pos = m_pos_raw.wrapping_sub(off >> 2);
            if m_pos == op { return lzo_finish(out, op, out_size); }
            let m_pos = m_pos.wrapping_sub(0x4000);
            let m_len = m_len + 2;
            lzo_copy_out(&mut out, op, m_pos, m_len)?; op += m_len;
            t = (src.get(ip-2).copied().unwrap_or(0) as usize) & 3;
        } else {
            let m_pos = op - 1 - (t >> 2) - ((src.get(ip).copied().ok_or_else(|| RevError::format("LZO: trunc"))? as usize) << 2);
            ip += 1;
            lzo_copy_out(&mut out, op, m_pos, 2)?; op += 2;
            t = (src.get(ip-2).copied().unwrap_or(0) as usize) & 3;
        }

        if t != 0 {
            if ip + t > src.len() || op + t > out.len() { return Err(RevError::format("LZO: OOB")); }
            out[op..op+t].copy_from_slice(&src[ip..ip+t]); ip += t; op += t;
        } else {
            if ip >= src.len() { break; }
            t = src[ip] as usize; ip += 1;
            if t >= 16 { continue; }
            // M1
            let m_pos = op - 1 - (t >> 2) - ((src.get(ip).copied().ok_or_else(|| RevError::format("LZO: trunc"))? as usize) << 2);
            ip += 1;
            lzo_copy_out(&mut out, op, m_pos, 2)?; op += 2;
            t = (src.get(ip-2).copied().unwrap_or(0) as usize) & 3;
            if t != 0 {
                if ip + t > src.len() || op + t > out.len() { return Err(RevError::format("LZO: OOB")); }
                out[op..op+t].copy_from_slice(&src[ip..ip+t]); ip += t; op += t;
            }
            if ip >= src.len() { break; }
            t = src[ip] as usize; ip += 1;
            continue;
        }

        if ip >= src.len() { break; }
        t = src[ip] as usize; ip += 1;
    }

    lzo_finish(out, op, out_size)
}

fn lzo_copy_out(out: &mut [u8], op: usize, m_pos: usize, m_len: usize) -> Result<()> {
    if m_pos >= op || op + m_len > out.len() { return Err(RevError::format("LZO: match OOB")); }
    for i in 0..m_len { out[op+i] = out[m_pos+i]; }
    Ok(())
}

fn lzo_finish(mut out: Vec<u8>, op: usize, out_size: usize) -> Result<Vec<u8>> {
    if op != out_size { out.truncate(op); return Err(RevError::format(format!("LZO: size mismatch (expected {out_size}, got {op})"))); }
    Ok(out)
}

pub fn lz4_modified_decompress(src: &[u8], out_size: usize) -> Result<Vec<u8>> {
    let mut ip: usize = 0;
    let n = src.len();
    let mut out: Vec<u8> = Vec::with_capacity(out_size);

    if out_size == 0 {
        if n == 1 && src[0] == 0 {
            return Ok(Vec::new());
        }
        return Err(RevError::format("LZ4(mod): empty output expected"));
    }

    while out.len() < out_size {
        if ip >= n {
            return Err(RevError::format("LZ4(mod): truncated token"));
        }
        let token = src[ip] ^ 0x20;
        ip += 1;

        let mut lit_len = (token & 0x0F) as usize;
        if lit_len == 15 {
            loop {
                if ip >= n { return Err(RevError::format("LZ4(mod): truncated lit len")); }
                let v = src[ip]; ip += 1;
                lit_len += v as usize;
                if !(ip < n.saturating_sub(15) && v == 255) { break; }
            }
        }

        let out_lit_end = out.len() + lit_len;
        if out_lit_end > out_size.saturating_sub(12) || ip + lit_len > n.saturating_sub(8) {
            if ip + lit_len != n || out_lit_end > out_size {
                return Err(RevError::format("LZ4(mod): final literal out of bounds"));
            }
            for i in 0..lit_len {
                out.push(src[ip + i] ^ 0x14);
            }
            return Ok(out);
        }

        if ip + lit_len > n || out_lit_end > out_size {
            return Err(RevError::format("LZ4(mod): literal out of bounds"));
        }
        for _ in 0..lit_len {
            out.push(src[ip] ^ 0xD7);
            ip += 1;
        }

        if ip + 2 > n { return Err(RevError::format("LZ4(mod): truncated offset")); }
        let enc_off = (src[ip] as u16) | ((src[ip + 1] as u16) << 8);
        ip += 2;

        let match_off = (((lit_len as u16) ^ enc_off ^ 0x1129) & 0xFFFF) as usize;
        if match_off == 0 { return Err(RevError::format("LZ4(mod): zero match offset")); }

        let mut match_len = ((token >> 4) & 0x0F) as usize;
        if match_len == 15 {
            loop {
                if ip >= n { return Err(RevError::format("LZ4(mod): truncated match len")); }
                let v = src[ip]; ip += 1;
                match_len += v as usize;
                if v != 255 { break; }
            }
        }
        match_len += 4;

        if out_lit_end < match_off { return Err(RevError::format("LZ4(mod): match offset before output")); }
        if out_lit_end + match_len > out_size { return Err(RevError::format("LZ4(mod): match out of bounds")); }

        let src_pos = out_lit_end - match_off;
        for i in 0..match_len {
            let b = out[src_pos + i];
            out.push(b);
        }
    }

    if out.len() != out_size {
        return Err(RevError::format(format!(
            "LZ4(mod): size mismatch (expected {out_size}, got {})",
            out.len()
        )));
    }
    Ok(out)
}

pub fn lz4_modified_compress(src: &[u8]) -> Vec<u8> {
    let n = src.len();
    if n == 0 {
        return vec![0u8 ^ 0x20];
    }

    let mut out: Vec<u8> = Vec::with_capacity(n);
    let mut table: Vec<i32> = vec![-1; 1 << 16];

    let hash_at = |buf: &[u8], p: usize| -> usize {
        let v = u32::from_le_bytes([buf[p], buf[p + 1], buf[p + 2], buf[p + 3]]);
        (((v.wrapping_mul(2654435761u32)) >> 16) as usize) & 0xFFFF
    };

    let push_extra = |out: &mut Vec<u8>, mut rem: usize| {
        while rem >= 255 { out.push(255); rem -= 255; }
        out.push(rem as u8);
    };

    let emit_last = |out: &mut Vec<u8>, lit: &[u8]| {
        let lit_len = lit.len();
        let mut token: u8 = 0;
        if lit_len >= 15 { token |= 0x0F; } else { token |= lit_len as u8; }
        out.push(token ^ 0x20);
        if lit_len >= 15 { push_extra(out, lit_len - 15); }
        for &b in lit { out.push(b ^ 0x14); }
    };

    let mut ip: usize = 0;
    let mut anchor: usize = 0;
    let limit = if n >= 32 { n - 32 } else { 0 };

    while ip + 4 <= n && ip < limit && anchor < limit {
        let h = hash_at(src, ip);
        let ref_pos = table[h];
        table[h] = ip as i32;

        let mut found_off: usize = 0;
        let mut found_len: usize = 0;
        if ref_pos >= 0 {
            let rp = ref_pos as usize;
            if rp < ip {
                let off = ip - rp;
                if off > 0 && off <= 0xFFFF && src[rp..rp + 4] == src[ip..ip + 4] {
                    let mut l = 4usize;
                    let max_l = n - ip;
                    while l < max_l && rp + l < ip && src[rp + l] == src[ip + l] { l += 1; }
                    if l >= 4 { found_off = off; found_len = l; }
                }
            }
        }

        if found_len < 4 { ip += 1; continue; }

        let lit_len = ip - anchor;
        if ip >= limit || anchor >= limit { break; }

        let mut mlen = found_len;
        if ip + mlen > n { mlen = n - ip; }
        if mlen < 4 { ip += 1; continue; }

        let mlen_enc = mlen - 4;
        let mut token: u8 = 0;
        if lit_len >= 15 { token |= 0x0F; } else { token |= lit_len as u8; }
        if mlen_enc >= 15 { token |= 0xF0; } else { token |= ((mlen_enc as u8) & 0x0F) << 4; }
        out.push(token ^ 0x20);
        if lit_len >= 15 { push_extra(&mut out, lit_len - 15); }
        for &b in &src[anchor..ip] { out.push(b ^ 0xD7); }

        let enc_off = ((found_off as u16) ^ (lit_len as u16) ^ 0x1129u16) as u16;
        out.extend_from_slice(&enc_off.to_le_bytes());
        if mlen_enc >= 15 { push_extra(&mut out, mlen_enc - 15); }

        ip += mlen;
        anchor = ip;
    }

    emit_last(&mut out, &src[anchor..n]);
    out
}

fn encode_directory_listing(names: &[String]) -> Result<Vec<u8>> {
    let mut plain = Vec::new();
    for name in names {
        plain.extend_from_slice(name.as_bytes());
        plain.push(b'\n');
    }
    let rem = plain.len() % 16;
    if rem != 0 {
        plain.extend(std::iter::repeat(0u8).take(16 - rem));
    }
    if plain.is_empty() {
        plain.extend(std::iter::repeat(0u8).take(16));
    }
    aes128_ecb_encrypt(&AES_KEY, &plain)
}

fn make_record(offset: u32, payload: &[u8], ctype: u8) -> Vec<u8> {
    let mut header = [0u8; PER_FILE_HEADER];
    let x = offset ^ TYPE_OBFUSCATION;
    let enc = x ^ ((ctype as u32) << 24);
    header[16..20].copy_from_slice(&enc.to_le_bytes());
    let mut out = Vec::with_capacity(PER_FILE_HEADER + payload.len());
    out.extend_from_slice(&header);
    out.extend_from_slice(payload);
    out
}

fn make_file_payload(raw: &[u8]) -> (u8, Vec<u8>) {
    if raw.is_empty() {
        return (1, Vec::new());
    }
    let compressed = lz4_modified_compress(raw);
    let ok = lz4_modified_decompress(&compressed, raw.len())
        .map(|out| out == raw)
        .unwrap_or(false);
    if ok {
        let mut t2 = Vec::with_capacity(4 + compressed.len());
        t2.extend_from_slice(&(raw.len() as u32).to_le_bytes());
        t2.extend_from_slice(&compressed);
        if t2.len() < raw.len() {
            return (2, t2);
        }
    }
    (1, raw.to_vec())
}

fn collect_dir(input: &Path, rel: &str, files: &mut Vec<(String, PathBuf)>, dirs: &mut Vec<(String, Vec<String>)>) -> Result<()> {
    let mut names: Vec<String> = Vec::new();
    let mut entries: Vec<_> = std::fs::read_dir(input).map_err(|e| io_err(input, e))?.collect::<std::result::Result<Vec<_>, _>>().map_err(|e| io_err(input, e))?;
    entries.sort_by_key(|e| e.file_name().to_string_lossy().to_lowercase());

    let mut child_dirs: Vec<(String, PathBuf, String)> = Vec::new();
    for entry in entries {
        let name = entry.file_name().to_string_lossy().to_string();
        if name == "." || name == ".." { continue; }
        let path = entry.path();
        let meta = entry.metadata().map_err(|e| io_err(&path, e))?;
        if meta.is_dir() {
            names.push(name.clone());
            let child_rel = if rel.is_empty() { name.clone() } else { format!("{}\\{}", rel, name) };
            child_dirs.push((child_rel, path, name));
        } else if meta.is_file() {
            names.push(name.clone());
            let file_rel = if rel.is_empty() { name.clone() } else { format!("{}\\{}", rel, name) };
            files.push((file_rel, path));
        }
    }

    dirs.push((rel.to_string(), names));
    for (child_rel, path, _name) in child_dirs {
        collect_dir(&path, &child_rel, files, dirs)?;
    }
    Ok(())
}

pub fn pack_dir(input_dir: impl AsRef<Path>, out_pg: impl AsRef<Path>) -> Result<PackReport> {
    let input_dir = input_dir.as_ref();
    let out_pg = out_pg.as_ref();

    let mut files: Vec<(String, PathBuf)> = Vec::new();
    let mut dirs: Vec<(String, Vec<String>)> = Vec::new();
    collect_dir(input_dir, "", &mut files, &mut dirs)?;

    struct Rec { path: String, payload: Vec<u8>, ctype: u8 }
    let mut records: Vec<Rec> = Vec::new();

    for (dir_rel, names) in &dirs {
        let listing = encode_directory_listing(names)?;
        let path = if dir_rel.is_empty() { DIR_MARKER.to_string() } else { format!("{}\\{}", dir_rel, DIR_MARKER) };
        records.push(Rec { path, payload: listing, ctype: 1 });
    }
    for (file_rel, src) in &files {
        let raw = std::fs::read(src).map_err(|e| io_err(src, e))?;
        let (ctype, payload) = make_file_payload(&raw);
        records.push(Rec { path: file_rel.clone(), payload, ctype });
    }

    records.sort_by(|a, b| {
        let ka = resource_key(&a.path);
        let kb = resource_key(&b.path);
        ka.cmp(&kb).then_with(|| a.path.to_lowercase().cmp(&b.path.to_lowercase()))
    });

    let mut data_blob: Vec<u8> = Vec::new();
    let mut toc_entries: Vec<TocEntry> = Vec::with_capacity(records.len());

    for rec in &records {
        let offset = (12 + data_blob.len()) as u32;
        let (a,b) = resource_key(&rec.path);
        let record = make_record(offset, &rec.payload, rec.ctype);
        let size = record.len() as u32;
        data_blob.extend_from_slice(&record);
        toc_entries.push(TocEntry { a, b, offset, size });
    }

    // TOC
    let mut toc_plain: Vec<u8> = Vec::with_capacity(toc_entries.len() * 16);
    for e in &toc_entries {
        toc_plain.extend_from_slice(&e.a.to_le_bytes());
        toc_plain.extend_from_slice(&e.b.to_le_bytes());
        toc_plain.extend_from_slice(&e.offset.to_le_bytes());
        toc_plain.extend_from_slice(&e.size.to_le_bytes());
    }
    let toc_offset = (12 + data_blob.len()) as u32;
    let toc_enc = aes128_ecb_encrypt(&AES_KEY, &toc_plain)?;

    // Extra index section (matches bootloader sub_45B980): count + (nameLen, name, encrypted 16-byte entry)
    let mut index_blob: Vec<u8> = Vec::new();
    index_blob.extend_from_slice(&(records.len() as u32).to_le_bytes());
    // index entries in the same order as records (stable and deterministic)
    for (rec, e) in records.iter().zip(toc_entries.iter()) {
        let name_bytes = rec.path.as_bytes();
        index_blob.extend_from_slice(&(name_bytes.len() as u32).to_le_bytes());
        index_blob.extend_from_slice(name_bytes);
        let mut entry_plain = [0u8; 16];
        entry_plain[0..4].copy_from_slice(&e.a.to_le_bytes());
        entry_plain[4..8].copy_from_slice(&e.b.to_le_bytes());
        entry_plain[8..12].copy_from_slice(&e.offset.to_le_bytes());
        entry_plain[12..16].copy_from_slice(&e.size.to_le_bytes());
        let entry_enc = aes128_ecb_encrypt(&AES_KEY, &entry_plain)?;
        index_blob.extend_from_slice(&entry_enc);
    }

    let mut out: Vec<u8> = Vec::with_capacity(12 + data_blob.len() + toc_enc.len() + index_blob.len());
    out.extend_from_slice(&MAGIC_YTGP.to_le_bytes());
    out.extend_from_slice(&(records.len() as u32 ^ COUNT_XOR_YTGP).to_le_bytes());
    out.extend_from_slice(&(toc_offset ^ TOC_XOR_YTGP).to_le_bytes());
    out.extend_from_slice(&data_blob);
    out.extend_from_slice(&toc_enc);
    out.extend_from_slice(&index_blob);

    if let Some(parent) = out_pg.parent() { std::fs::create_dir_all(parent).map_err(|e| io_err(parent, e))?; }
    std::fs::write(out_pg, &out).map_err(|e| io_err(out_pg, e))?;

    Ok(PackReport { files: files.len(), dirs: dirs.len() })
}

fn normalize_dir(dir: &str) -> String {
    dir.trim()
        .trim_matches(|c| c == '\\' || c == '/')
        .replace('/', "\\")
}

fn normalize_file_path(path: &str) -> String {
    path.trim().replace('/', "\\")
}

fn join_path(dir: &str, name: &str) -> String {
    if dir.is_empty() {
        name.to_string()
    } else {
        format!("{dir}\\{name}")
    }
}

fn extension_of(name: &str) -> String {
    match name.rsplit_once('.') {
        Some((_, ext)) if !ext.is_empty() => ext.to_ascii_lowercase(),
        _ => String::new(),
    }
}

fn to_fs_rel(path: &str) -> PathBuf {
    let mut rel = PathBuf::new();
    for part in path.split('\\') {
        if part.is_empty() || part == "." || part == ".." {
            continue;
        }
        rel.push(safe_component(part));
    }
    if rel.as_os_str().is_empty() {
        rel.push("_");
    }
    rel
}

fn safe_component(name: &str) -> String {
    let mut s = String::with_capacity(name.len());
    for ch in name.chars() {
        let bad = matches!(ch, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*')
            || ch.is_control();
        s.push(if bad { '_' } else { ch });
    }
    let trimmed = s.trim().trim_end_matches([' ', '.']).to_string();
    if trimmed.is_empty() {
        "_".to_string()
    } else {
        trimmed
    }
}
