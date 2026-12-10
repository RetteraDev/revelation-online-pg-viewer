import init, {
  close_archive,
  decompile_script,
  get_dir_entry_range,
  get_file_entry_range,
  list_dir_from_bytes,
  open_archive_meta,
  read_file_from_bytes,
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
};

export type DecompileResult = {
  source: string;
  clean: boolean;
};

type Range = { offset: number; size: number };

let ready: Promise<void> | null = null;
let currentFile: File | null = null;

export async function ensureWasm() {
  if (!ready) ready = init().then(() => undefined);
  return ready;
}

async function readSlice(offset: number, size: number): Promise<Uint8Array> {
  if (!currentFile) throw new Error("Файл архива не выбран");
  const buf = await currentFile.slice(offset, offset + size).arrayBuffer();
  return new Uint8Array(buf);
}

function parseHeader(header: Uint8Array) {
  const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
  const magic = view.getUint32(0, true);
  if (magic !== 0x70677479) {
    throw new Error(`Не ytgp архив (magic=0x${magic.toString(16)})`);
  }
  const countXor = view.getUint32(4, true);
  const tocXor = view.getUint32(8, true);
  const count = (countXor ^ 0x20141203) >>> 0;
  const tocOffset = (tocXor ^ 0x6f61a5ea) >>> 0;
  return { count, tocOffset };
}

export async function openArchive(file: File): Promise<ArchiveInfo> {
  await ensureWasm();
  const header = new Uint8Array(await file.slice(0, 12).arrayBuffer());
  const { count, tocOffset } = parseHeader(header);
  const tocSize = count * 16;
  const toc = new Uint8Array(await file.slice(tocOffset, tocOffset + tocSize).arrayBuffer());
  const info = open_archive_meta(file.name, header, toc) as ArchiveInfo;
  currentFile = file;
  return info;
}

export async function listDir(path: string): Promise<PgEntry[]> {
  await ensureWasm();
  const range = get_dir_entry_range(path) as Range;
  const raw = await readSlice(range.offset, range.size);
  return list_dir_from_bytes(path, raw, range.offset) as PgEntry[];
}

export async function readFile(path: string): Promise<Uint8Array> {
  await ensureWasm();
  const range = get_file_entry_range(path) as Range;
  const raw = await readSlice(range.offset, range.size);
  const bytes = read_file_from_bytes(raw, range.offset) as Uint8Array | number[];
  return bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
}

export async function decompileScript(bytes: Uint8Array): Promise<DecompileResult> {
  await ensureWasm();
  return decompile_script(bytes) as DecompileResult;
}

export async function closeArchive() {
  if (!ready) return;
  await ensureWasm();
  close_archive();
  currentFile = null;
}
