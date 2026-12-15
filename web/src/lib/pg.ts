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
  /** Source archive name for files (game-resolved winner). */
  source?: string;
  /** For family nodes: number of archives in group. */
  archiveCount?: number;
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

type FamilyInfo = {
  key: string;      // unique, e.g. "char" or "universes/eg/00_xsc"
  name: string;     // display name
  relDir: string;   // "" or "universes/eg"
  files: File[];
  archiveIndices: number[];
};

let ready: Promise<void> | null = null;
let vfsFiles: File[] = [];
let vfsNames: string[] = [];
let families: FamilyInfo[] = [];
let familiesByKey: Map<string, FamilyInfo> = new Map();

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

function archiveFamilyBaseName(name: string): string {
  const noExt = name.replace(/\.pg$/i, "");
  const m = noExt.match(/^(.*)\.(\d+)$/);
  return (m ? m[1] : noExt).toLowerCase();
}

function archiveRelPath(file: File): string {
  const rp = ((file as any).webkitRelativePath || file.name).replace(/\\/g, "/");
  const parts = rp.split("/").filter(Boolean);
  // When the game root is selected, paths look like "<Game>/res/<sub...>/<arch>.pg".
  // When res itself is selected, paths look like "res/<sub...>/<arch>.pg".
  // Strip everything up to and including the res/ folder so both selections produce
  // the same archive-relative layout (char.pg, universes/eg/00_xsc.pg, ...).
  const resIdx = parts.findIndex((p: string) => p.toLowerCase() === "res");
  if (resIdx !== -1) return parts.slice(resIdx + 1).join("/");
  // Otherwise drop the selected root directory name if present.
  if (parts.length > 1) return parts.slice(1).join("/");
  return parts.join("/");
}

function relDirOf(file: File): string {
  const rel = archiveRelPath(file);
  const idx = rel.lastIndexOf("/");
  return idx === -1 ? "" : rel.slice(0, idx).toLowerCase();
}

let dirListingQueue: Promise<void> = Promise.resolve();

async function mergeDirListing(refs: VfsDirRef[], innerPath: string): Promise<PgEntry[]> {
  // Read raw listing chunks concurrently, but keep the WASM accumulator
  // begin/add/finish section strictly serialized: it is global thread-local state.
  const chunks: Array<{ archiveIndex: number; raw: Uint8Array; offset: number }> = [];
  for (const ref of refs) {
    const file = vfsFiles[ref.archive_index];
    if (!file) continue;
    const raw = await readSliceFrom(file, ref.offset, ref.size);
    chunks.push({ archiveIndex: ref.archive_index, raw, offset: ref.offset });
  }

  const prev = dirListingQueue;
  let release!: () => void;
  dirListingQueue = new Promise<void>((resolve) => {
    release = resolve;
  });
  await prev;
  try {
    vfs_dir_listing_begin();
    for (const c of chunks) {
      vfs_dir_listing_add_chunk(c.archiveIndex, innerPath, c.raw, c.offset);
    }
    return vfs_dir_listing_finish() as PgEntry[];
  } finally {
    release();
  }
}

async function loadAllIntoGlobalVfs(files: File[]): Promise<{ opened: File[]; totalEntries: number }> {
  vfs_reset();
  const opened: File[] = [];
  const names: string[] = [];
  let totalEntries = 0;
  for (const file of files) {
    const header = new Uint8Array(await file.slice(0, 12).arrayBuffer());
    let parsed;
    try {
      parsed = parseHeader(header);
    } catch {
      continue;
    }
    const toc = new Uint8Array(await file.slice(parsed.tocOffset, parsed.tocOffset + parsed.count * 16).arrayBuffer());
    const info = vfs_add_archive_meta(file.name, header, toc) as { archive_index: number; name: string; entries: number };
    // info.archive_index should match opened.length
    totalEntries += info.entries;
    opened.push(file);
    names.push(file.name);
  }
  vfsFiles = opened;
  vfsNames = names;
  return { opened, totalEntries };
}

function buildFamilies(openedFiles: File[]) {
  // openedFiles are in the same order they were loaded into the VFS.
  const map = new Map<string, FamilyInfo>();

  // We need archive indices aligned with vfsFiles/openedFiles.
  // Build family key using relDir + base name.
  for (let i = 0; i < openedFiles.length; i++) {
    const f = openedFiles[i];
    const rd = relDirOf(f);
    const base = archiveFamilyBaseName(f.name);
    const key = rd ? `${rd}/${base}` : base;
    let fam = map.get(key);
    if (!fam) {
      fam = { key, name: base, relDir: rd, files: [], archiveIndices: [] };
      map.set(key, fam);
    }
    fam.files.push(f);
    fam.archiveIndices.push(i);
  }

  families = Array.from(map.values()).sort((a, b) => {
    const da = a.relDir.localeCompare(b.relDir);
    if (da !== 0) return da;
    return a.name.localeCompare(b.name);
  });
  familiesByKey = new Map(families.map((f) => [f.key, f]));
}

export async function openGameFolder(files: File[]): Promise<ArchiveInfo> {
  await ensureWasm();

  const pgFiles = files.filter((f) => /\.pg$/i.test(f.name));
  const inRes = pgFiles.filter((f) => /(^|[\\/])res[\\/]/i.test((f as any).webkitRelativePath || f.name));
  const selected = (inRes.length > 0 ? inRes : pgFiles).slice();
  selected.sort((a, b) => {
    const ra = relDirOf(a).localeCompare(relDirOf(b));
    if (ra !== 0) return ra;
    const ka = archiveSortKey(a.name);
    const kb = archiveSortKey(b.name);
    if (ka[0] !== kb[0]) return ka[0] < kb[0] ? -1 : 1;
    if (ka[1] !== kb[1]) return ka[1] - kb[1];
    return ka[2] < kb[2] ? -1 : ka[2] > kb[2] ? 1 : 0;
  });

  if (selected.length === 0) {
    throw new Error("В выбранной папке не найдено .pg архивов. Выберите корень игры или папку res.");
  }

  const { opened, totalEntries } = await loadAllIntoGlobalVfs(selected);
  if (opened.length === 0) {
    throw new Error("Не удалось открыть ни один поддерживаемый .pg архив в выбранной папке.");
  }

  // Build families from the actually-opened files (skip unsupported)
  buildFamilies(opened);

  return { name: "res (VFS)", entries: totalEntries, archives: opened.length };
}

function listVirtualDir(relDir: string): PgEntry[] {
  const prefix = relDir ? relDir + "/" : "";
  const dirNames = new Set<string>();
  const out: PgEntry[] = [];

  for (const fam of families) {
    if (relDir && !fam.key.startsWith(prefix)) continue;
    if (!relDir && fam.relDir === "") {
      // family directly at root
      out.push({
        name: fam.name,
        path: `__fam__:${fam.key}`,
        is_dir: true,
        extension: "",
        size: 0,
        archiveCount: fam.files.length,
      });
      continue;
    }

    const rest = relDir ? fam.key.slice(prefix.length) : fam.key;
    const parts = rest.split("/").filter(Boolean);
    if (parts.length === 0) continue;
    if (parts.length === 1) {
      // family directly in this dir
      out.push({
        name: fam.name,
        path: `__fam__:${fam.key}`,
        is_dir: true,
        extension: "",
        size: 0,
        archiveCount: fam.files.length,
      });
    } else {
      const childDir = parts[0];
      if (!dirNames.has(childDir)) {
        dirNames.add(childDir);
        const childRel = relDir ? `${relDir}/${childDir}` : childDir;
        out.push({
          name: childDir,
          path: `__vdir__:${childRel}`,
          is_dir: true,
          extension: "",
          size: 0,
        });
      }
    }
  }

  out.sort((a, b) => {
    if (a.is_dir !== b.is_dir) return a.is_dir ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  return out;
}

async function listFamilyDir(familyKey: string, innerPath: string): Promise<PgEntry[]> {
  const fam = familiesByKey.get(familyKey);
  if (!fam) throw new Error(`Unknown archive family: ${familyKey}`);
  const allowed = new Set(fam.archiveIndices);
  const refs = (vfs_dir_refs(innerPath) as VfsDirRef[]).filter((r) => allowed.has(r.archive_index));
  if (refs.length === 0) {
    // Empty dir is possible in merged view; return empty list instead of hard error.
    return [];
  }
  const entries = await mergeDirListing(refs, innerPath);
  // Re-scope paths to family namespace so tree node ids are unique and stable.
  // Normalize core's backslash separators to forward slashes for the web tree.
  return entries.map((e) => ({
    ...e,
    path: `__f__:${familyKey}::${e.path.replace(/\\/g, "/")}`,
  }));
}

function parseFamilyPath(path: string): { familyKey: string; inner: string } | null {
  if (path.startsWith("__fam__:")) {
    return { familyKey: path.slice("__fam__:".length), inner: "" };
  }
  if (path.startsWith("__f__:")) {
    const rest = path.slice("__f__:".length);
    const sep = rest.indexOf("::");
    if (sep === -1) return { familyKey: rest, inner: "" };
    return { familyKey: rest.slice(0, sep), inner: rest.slice(sep + 2) };
  }
  return null;
}

export async function listDir(path: string): Promise<PgEntry[]> {
  await ensureWasm();

  if (path === "") {
    return listVirtualDir("");
  }
  if (path.startsWith("__vdir__:")) {
    return listVirtualDir(path.slice("__vdir__:".length));
  }
  const fam = parseFamilyPath(path);
  if (fam) {
    return listFamilyDir(fam.familyKey, fam.inner);
  }

  // Fallback: treat as global VFS path (shouldn't normally happen in new UI)
  const refs = vfs_dir_refs(path) as VfsDirRef[];
  if (refs.length === 0) return [];
  return mergeDirListing(refs, path);
}

export type ReadFileResult = { bytes: Uint8Array; sourceArchive: string; resolvedPath: string };

export async function readFile(path: string): Promise<Uint8Array> {
  const r = await readFileResolved(path);
  return r.bytes;
}

export async function readFileResolved(path: string): Promise<ReadFileResult> {
  await ensureWasm();
  // If path is family-scoped, resolve by inner path globally (game-like).
  const fam = parseFamilyPath(path);
  const inner = fam ? fam.inner : path;
  if (!inner || inner.endsWith("/")) {
    throw new Error("Cannot read a directory");
  }
  const ref = vfs_resolve_file(inner) as VfsFileRef;
  const file = vfsFiles[ref.archive_index];
  if (!file) throw new Error(`VFS archive not loaded for index ${ref.archive_index}`);
  const raw = await readSliceFrom(file, ref.offset, ref.size);
  const bytes = vfs_read_file_from_bytes(ref.archive_index, raw, ref.offset) as Uint8Array | number[];
  return {
    bytes: bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes),
    sourceArchive: vfsNames[ref.archive_index] || file.name,
    resolvedPath: inner,
  };
}

export function getArchiveNameByIndex(index: number): string | null {
  return vfsNames[index] || null;
}

/** Archive family base names, e.g. "char", "env", "system" (used to normalize resource paths). */
export function getArchiveFamilyBaseNames(): string[] {
  return families.map((f) => f.name.toLowerCase());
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
  vfsNames = [];
  families = [];
  familiesByKey = new Map();
}
