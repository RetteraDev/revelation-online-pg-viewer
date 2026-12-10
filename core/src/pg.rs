use aes::cipher::{generic_array::GenericArray, BlockDecrypt, KeyInit};
use aes::Aes128;
use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

use crate::{io_err, write_file_bytes, Result, RevError};

const MAGIC_YTGP: u32 = 0x7067_7479; // "ytgp"
const COUNT_XOR_YTGP: u32 = 0x2014_1203;
const TOC_XOR_YTGP: u32 = 0x6F61_A5EA;
const TYPE_OBFUSCATION: u32 = 0xCFFE_FABB;
const PER_FILE_HEADER: usize = 24;
const HASH_SUFFIX: &str = "sha1";
const DIR_MARKER: &str = "__d__";

// Ключ AES-128 (из tianyu.exe) — константа формата.
const AES_KEY: [u8; 16] = [
    0x51, 0x04, 0xCF, 0x12, 0x17, 0x97, 0xCB, 0xCE,
    0xD6, 0x33, 0xA1, 0x90, 0xD4, 0xFF, 0xF4, 0xBF,
];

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

/// Элемент каталога (только текущий уровень).
#[derive(Debug, Clone)]
pub struct DirEntry {
    /// Имя файла или папки (как в архиве).
    pub name: String,
    /// Полный путь внутри архива.
    pub path: String,
    /// Это папка.
    pub is_dir: bool,
    /// Расширение без точки (у папки пустое).
    pub extension: String,
    /// Размер записи из TOC (байты в архиве).
    pub size: u32,
}

#[derive(Debug, Clone, Copy, Default)]
pub struct ExtractReport {
    pub files: usize,
    pub dirs: usize,
    pub errors: usize,
}

enum Source {
    File { path: PathBuf, file: File },
    Memory { bytes: Vec<u8> },
    None,
}

pub struct PgArchive {
    name: String,
    source: Source,
    entries: Vec<TocEntry>,
    key_index: HashMap<(u32, u32), usize>,
}

#[derive(Debug, Clone, Copy)]
pub struct ByteRange {
    pub offset: u32,
    pub size: u32,
}

impl PgArchive {
    /// Открывает архив с диска: читает header + дешифрует TOC.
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
        let (count, toc_offset) = parse_header(&header)?;
        let toc_len = count
            .checked_mul(16)
            .ok_or_else(|| RevError::format("PG: слишком большой TOC"))?;

        file.seek(SeekFrom::Start(toc_offset))
            .map_err(|e| io_err(&path, e))?;
        let mut toc_raw = vec![0u8; toc_len];
        file.read_exact(&mut toc_raw).map_err(|e| io_err(&path, e))?;

        let (entries, key_index) = parse_toc(&toc_raw, count)?;
        Ok(Self {
            name,
            source: Source::File { path, file },
            entries,
            key_index,
        })
    }

    /// Открывает архив из байтов (удобно для WASM/браузера).
    pub fn from_bytes(name: impl Into<String>, bytes: Vec<u8>) -> Result<Self> {
        let name = name.into();
        if bytes.len() < 12 {
            return Err(RevError::format("PG: файл слишком маленький"));
        }
        let mut header = [0u8; 12];
        header.copy_from_slice(&bytes[..12]);
        let (count, toc_offset) = parse_header(&header)?;

        let start = toc_offset as usize;
        let end = start
            .checked_add(count * 16)
            .ok_or_else(|| RevError::format("PG: переполнение размера TOC"))?;
        if end > bytes.len() {
            return Err(RevError::format("PG: TOC выходит за границы файла"));
        }
        let toc_raw = &bytes[start..end];
        let (entries, key_index) = parse_toc(toc_raw, count)?;

        Ok(Self {
            name,
            source: Source::Memory { bytes },
            entries,
            key_index,
        })
    }

    /// Открывает архив только по header+TOC (без хранения payload в памяти).
    pub fn from_header_and_toc(name: impl Into<String>, header: &[u8], toc_raw: &[u8]) -> Result<Self> {
        let name = name.into();
        if header.len() < 12 {
            return Err(RevError::format("PG: header слишком короткий"));
        }
        let mut h = [0u8; 12];
        h.copy_from_slice(&header[..12]);
        let (count, _toc_offset) = parse_header(&h)?;
        let (entries, key_index) = parse_toc(toc_raw, count)?;
        Ok(Self {
            name,
            source: Source::None,
            entries,
            key_index,
        })
    }

    /// Диапазон записи каталога (__d__) в архиве.
    pub fn dir_entry_range(&self, dir: &str) -> Result<ByteRange> {
        let dir = normalize_dir(dir);
        let listing_path = if dir.is_empty() {
            DIR_MARKER.to_string()
        } else {
            format!("{dir}\\{DIR_MARKER}")
        };
        self.entry_range_by_path(&listing_path)
    }

    /// Диапазон записи файла в архиве.
    pub fn file_entry_range(&self, path: &str) -> Result<ByteRange> {
        let rel = normalize_file_path(path);
        self.entry_range_by_path(&rel)
    }

    fn entry_range_by_path(&self, path: &str) -> Result<ByteRange> {
        let idx = self
            .find_index(path)
            .ok_or_else(|| RevError::format(format!("Запись не найдена в архиве: {path}")))?;
        let e = self
            .entries
            .get(idx)
            .ok_or_else(|| RevError::format("Неверный индекс записи TOC"))?;
        Ok(ByteRange { offset: e.offset, size: e.size })
    }

    /// Разбирает запись каталога из сырого диапазона архива.
    pub fn list_dir_from_entry_bytes(&mut self, dir: &str, raw: &[u8], entry_offset: u32) -> Result<Vec<DirEntry>> {
        let dir = normalize_dir(dir);
        let data = self.decode_entry_bytes(entry_offset, raw)?;
        let names = decode_directory_listing(&data)?;
        self.build_dir_entries(&dir, names)
    }

    /// Читает файл из сырого диапазона архива.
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
            return Err(RevError::format("Слишком маленькая запись файла"));
        }
        let mut header = [0u8; PER_FILE_HEADER];
        header.copy_from_slice(&raw[..PER_FILE_HEADER]);
        let payload = &raw[PER_FILE_HEADER..];
        let ctype = file_type(offset, &header);
        match ctype {
            1 => Ok(payload.to_vec()),
            2 => {
                if payload.len() < 4 {
                    return Err(RevError::format("type2: слишком короткий payload"));
                }
                let out_size = u32::from_le_bytes(payload[0..4].try_into().unwrap()) as usize;
                lz4_modified_decompress(&payload[4..], out_size)
            }
            _ => Err(RevError::format(format!("Неподдерживаемый тип записи: {ctype}"))),
        }
    }

    pub fn name(&self) -> &str {
        &self.name
    }

    pub fn entry_count(&self) -> usize {
        self.entries.len()
    }

    /// Возвращает элементы одного уровня каталога.
    pub fn list_dir(&mut self, dir: &str) -> Result<Vec<DirEntry>> {
        let dir = normalize_dir(dir);
        let names = self.read_dir_listing(&dir)?;
        let mut out = Vec::with_capacity(names.len());

        for name in names {
            let child_path = join_path(&dir, &name);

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

            // Имя из __d__ не резолвится — пропускаем (unresolved).
        }

        out.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
        Ok(out)
    }

    /// Читает конкретный файл и возвращает распакованные байты.
    pub fn read_file(&mut self, path: &str) -> Result<Vec<u8>> {
        let rel = normalize_file_path(path);
        let idx = self
            .find_index(&rel)
            .ok_or_else(|| RevError::format(format!("Файл не найден в архиве: {rel}")))?;
        self.read_entry_by_index(idx)
    }

    /// Извлекает весь архив в папку с иерархией.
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
                Err(_) => continue, // нет __d__ — пропускаем ветку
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
            RevError::format(format!("Не найдено оглавление директории: {listing_path}"))
        })?;
        let data = self.read_entry_by_index(idx)?;
        decode_directory_listing(&data)
    }

    fn read_entry_by_index(&mut self, idx: usize) -> Result<Vec<u8>> {
        let e = *self
            .entries
            .get(idx)
            .ok_or_else(|| RevError::format("Неверный индекс записи TOC"))?;

        if (e.size as usize) < PER_FILE_HEADER {
            return Err(RevError::format("Запись меньше заголовка файла"));
        }

        let raw = self.read_at(e.offset as usize, e.size as usize)?;
        let mut header = [0u8; PER_FILE_HEADER];
        header.copy_from_slice(&raw[..PER_FILE_HEADER]);
        let payload = &raw[PER_FILE_HEADER..];

        let ctype = file_type(e.offset, &header);
        match ctype {
            1 => Ok(payload.to_vec()),
            2 => {
                if payload.len() < 4 {
                    return Err(RevError::format("type2: слишком короткий payload"));
                }
                let out_size = u32::from_le_bytes(payload[0..4].try_into().unwrap()) as usize;
                lz4_modified_decompress(&payload[4..], out_size)
            }
            _ => Err(RevError::format(format!(
                "Неподдерживаемый тип записи: {ctype}"
            ))),
        }
    }

    fn read_at(&mut self, offset: usize, len: usize) -> Result<Vec<u8>> {
        match &mut self.source {
            Source::Memory { bytes } => {
                let end = offset
                    .checked_add(len)
                    .ok_or_else(|| RevError::format("PG: переполнение offset"))?;
                if end > bytes.len() {
                    return Err(RevError::format("PG: чтение за границами буфера"));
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
            Source::None => Err(RevError::format("PG: архив открыт только по метаданным (нет payload)")),
        }
    }
}

fn parse_header(header: &[u8; 12]) -> Result<(usize, u64)> {
    let magic = u32::from_le_bytes(header[0..4].try_into().unwrap());
    let count_xor = u32::from_le_bytes(header[4..8].try_into().unwrap());
    let toc_xor = u32::from_le_bytes(header[8..12].try_into().unwrap());
    if magic != MAGIC_YTGP {
        return Err(RevError::format(format!(
            "Не ytgp архив (magic=0x{magic:08X})"
        )));
    }
    let count = (count_xor ^ COUNT_XOR_YTGP) as usize;
    let toc_offset = (toc_xor ^ TOC_XOR_YTGP) as u64;
    Ok((count, toc_offset))
}

fn parse_toc(toc_raw: &[u8], count: usize) -> Result<(Vec<TocEntry>, HashMap<(u32, u32), usize>)> {
    let toc_plain = aes128_ecb_decrypt(&AES_KEY, toc_raw)?;
    let mut entries = Vec::with_capacity(count);
    for i in 0..count {
        let p = i * 16;
        if p + 16 > toc_plain.len() {
            return Err(RevError::format("PG: TOC повреждён"));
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

fn file_type(offset: u32, header: &[u8; PER_FILE_HEADER]) -> u8 {
    let enc = u32::from_le_bytes(header[16..20].try_into().unwrap());
    (((offset ^ enc ^ TYPE_OBFUSCATION) >> 24) & 0xFF) as u8
}

fn resource_key(path: &str) -> (u32, u32) {
    // Ключ строится из lower(path) + "sha1".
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
        return Err(RevError::format("AES: длина не кратна 16 байтам"));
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

fn decode_directory_listing(data: &[u8]) -> Result<Vec<String>> {
    if data.is_empty() {
        return Ok(Vec::new());
    }
    if data.len() % 16 != 0 {
        return Err(RevError::format(format!(
            "Данные каталога не выровнены по AES-блоку ({} байт)",
            data.len()
        )));
    }

    let plain = aes128_ecb_decrypt(&AES_KEY, data)?;
    let mut names = Vec::new();

    for chunk in plain.split(|b| *b == b'\n') {
        // Убираем управляющие/мусорные символы по краям.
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
        // Если есть непечатные управляющие символы - пропускаем.
        if chunk.iter().any(|b| *b < 0x20) {
            continue;
        }
        let name = String::from_utf8_lossy(chunk).to_string();
        if name.is_empty() || name == "." || name == ".." || name.len() > 255 {
            continue;
        }
        names.push(name);
    }

    Ok(names)
}


fn lz4_modified_decompress(src: &[u8], out_size: usize) -> Result<Vec<u8>> {

    let mut ip: usize = 0;
    let n = src.len();
    let mut out: Vec<u8> = Vec::with_capacity(out_size);

    if out_size == 0 {
        if n == 1 && src[0] == 0 {
            return Ok(Vec::new());
        }
        return Err(RevError::format("невалидный пустой LZ4-поток"));
    }

    while out.len() < out_size {
        if ip >= n {
            return Err(RevError::format("LZ4: неожиданный конец (token)"));
        }
        let token = src[ip] ^ 0x20;
        ip += 1;

        let mut lit_len = (token & 0x0F) as usize;
        if lit_len == 15 {
            loop {
                if ip >= n {
                    return Err(RevError::format("LZ4: неожиданный конец (lit len)"));
                }
                let v = src[ip];
                ip += 1;
                lit_len += v as usize;
                if !(ip < n.saturating_sub(15) && v == 255) {
                    break;
                }
            }
        }

        let out_lit_end = out.len() + lit_len;

        // Финальный блок литералов: другой XOR (0x14), матча после него нет.
        if out_lit_end > out_size.saturating_sub(12) || ip + lit_len > n.saturating_sub(8) {
            if ip + lit_len != n || out_lit_end > out_size {
                return Err(RevError::format("LZ4: повреждён финальный literal"));
            }
            for i in 0..lit_len {
                out.push(src[ip + i] ^ 0x14);
            }
            return Ok(out);
        }

        if ip + lit_len > n || out_lit_end > out_size {
            return Err(RevError::format("LZ4: выход за границы literal"));
        }
        for _ in 0..lit_len {
            out.push(src[ip] ^ 0xD7);
            ip += 1;
        }

        if ip + 2 > n {
            return Err(RevError::format("LZ4: неожиданный конец (offset)"));
        }
        let enc_off = (src[ip] as u16) | ((src[ip + 1] as u16) << 8);
        ip += 2;

        let match_off = (((lit_len as u16) ^ enc_off ^ 0x1129) & 0xFFFF) as usize;
        if match_off == 0 {
            return Err(RevError::format("LZ4: нулевой match offset"));
        }

        let mut match_len = ((token >> 4) & 0x0F) as usize;
        if match_len == 15 {
            loop {
                if ip >= n {
                    return Err(RevError::format("LZ4: неожиданный конец (match len)"));
                }
                let v = src[ip];
                ip += 1;
                match_len += v as usize;
                if v != 255 {
                    break;
                }
            }
        }
        match_len += 4;

        if out_lit_end < match_off {
            return Err(RevError::format("LZ4: match offset до начала выхода"));
        }
        if out_lit_end + match_len > out_size {
            return Err(RevError::format("LZ4: match выходит за размер выхода"));
        }

        let src_pos = out_lit_end - match_off;
        for i in 0..match_len {
            let b = out[src_pos + i];
            out.push(b);
        }
    }

    if out.len() != out_size {
        return Err(RevError::format(format!(
            "LZ4: размер не совпал (ожидали {out_size}, получили {})",
            out.len()
        )));
    }
    Ok(out)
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
