import init, {
  decompile_script,
  vfs_add_archive_meta,
  vfs_dir_listing_add_chunk,
  vfs_dir_listing_begin,
  vfs_dir_listing_finish,
  vfs_dir_refs,
  vfs_read_file_from_bytes,
  vfs_reset,
  vfs_resolve_file,
} from "@/wasm/pkg/revonline_core.js";

export type PgEntry = {
  name: string;
  path: string;
  is_dir: boolean;
  extension: string;
  size: number;
};

export type ArchiveInfo = {
  name: string;
  entries: number;
  archives?: number;
};

export type DecompileResult = {
  source: string;
  clean: boolean;
};

type VfsFileRef = { archive_index: number; offset: number; size: number };
type VfsDirRef = { archive_index: number; offset: number; size: number };

let ready: Promise<void> | null = null;
let vfsFiles: File[] = [];

export async function ensureWasm() {
  if (!ready) ready = init().then(() => undefined);
  return ready;
}

async function readSliceFrom(file: File, offset: number, size: number): Promise<Uint8Array> {
  const buf = await file.slice(offset, offset + size).arrayBuffer();
  return new Uint8Array(buf);
}

function parseHeader(header: Uint8Array) {
  const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
  const magic = view.getUint32(0, true);
  if (magic !== 0x70677479 && magic !== 0x62676732) {
    throw new Error(`Unsupported PG archive magic (0x${magic.toString(16)})`);
  }
  const countXor = view.getUint32(4, true);
  const tocXor = view.getUint32(8, true);
  if (magic === 0x70677479) {
    const count = (countXor ^ 0x20141203) >>> 0;
    const tocOffset = (tocXor ^ 0x6f61a5ea) >>> 0;
    return { count, tocOffset };
  }
  const count = (countXor ^ 0x27252421) >>> 0;
  const tocOffset = (tocXor ^ 0x3b343432) >>> 0;
  return { count, tocOffset };
}

function archiveSortKey(name: string): [string, number, string] {
  const noExt = name.replace(/\.pg$/i, "");
  const m = noExt.match(/^(.*)\.(\d+)$/);
  if (m) return [m[1].toLowerCase(), Number(m[2]), name.toLowerCase()];
  return [noExt.toLowerCase(), -1, name.toLowerCase()];
}

export async function openGameFolder(files: File[]): Promise<ArchiveInfo> {
  await ensureWasm();
  vfs_reset();

  // Pick only .pg files. Prefer files under a res/ directory when present.
  const pgFiles = files.filter((f) => /\.pg$/i.test(f.name));
  const inRes = pgFiles.filter((f) => /(^|[\\/])res[\\/]/i.test((f as any).webkitRelativePath || f.name));
  const selected = (inRes.length > 0 ? inRes : pgFiles).slice();
  selected.sort((a, b) => {
    const ka = archiveSortKey(a.name);
    const kb = archiveSortKey(b.name);
    if (ka[0] !== kb[0]) return ka[0] < kb[0] ? -1 : 1;
    if (ka[1] !== kb[1]) return ka[1] - kb[1];
    return ka[2] < kb[2] ? -1 : ka[2] > kb[2] ? 1 : 0;
  });

  if (selected.length === 0) {
    throw new Error("В выбранной папке не найдено .pg архивов. Выберите корень игры или папку res.");
  }

  const opened: File[] = [];
  let totalEntries = 0;
  for (const file of selected) {
    const header = new Uint8Array(await file.slice(0, 12).arrayBuffer());
    let parsed;
    try {
      parsed = parseHeader(header);
    } catch {
      continue; // skip unsupported files
    }
    const toc = new Uint8Array(await file.slice(parsed.tocOffset, parsed.tocOffset + parsed.count * 16).arrayBuffer());
    const info = vfs_add_archive_meta(file.name, header, toc) as { archive_index: number; name: string; entries: number };
    totalEntries += info.entries;
    opened.push(file);
  }

  if (opened.length === 0) {
    throw new Error("Не удалось открыть ни один поддерживаемый .pg архив в выбранной папке.");
  }

  vfsFiles = opened;
  return { name: "res (VFS)", entries: totalEntries, archives: opened.length };
}

export async function listDir(path: string): Promise<PgEntry[]> {
  await ensureWasm();
  const refs = vfs_dir_refs(path) as VfsDirRef[];
  if (refs.length === 0) {
    throw new Error(`Directory not found in VFS: ${path || "<root>"}`);
  }
  vfs_dir_listing_begin();
  for (const ref of refs) {
    const file = vfsFiles[ref.archive_index];
    if (!file) continue;
    const raw = await readSliceFrom(file, ref.offset, ref.size);
    vfs_dir_listing_add_chunk(ref.archive_index, path, raw, ref.offset);
  }
  return vfs_dir_listing_finish() as PgEntry[];
}

export async function readFile(path: string): Promise<Uint8Array> {
  await ensureWasm();
  const ref = vfs_resolve_file(path) as VfsFileRef;
  const file = vfsFiles[ref.archive_index];
  if (!file) throw new Error(`VFS archive not loaded for index ${ref.archive_index}`);
  const raw = await readSliceFrom(file, ref.offset, ref.size);
  const bytes = vfs_read_file_from_bytes(ref.archive_index, raw, ref.offset) as Uint8Array | number[];
  return bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
}

export async function decompileScript(bytes: Uint8Array): Promise<DecompileResult> {
  await ensureWasm();
  return decompile_script(bytes) as DecompileResult;
}

export async function closeArchive() {
  if (!ready) return;
  await ensureWasm();
  vfs_reset();
  vfsFiles = [];
}
