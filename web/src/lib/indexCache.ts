import type { PgEntry } from "./pg";

type CompactCacheRecord = {
  key: string;
  createdAt: number;
  version: 2;
  count: number;
  paths: string[];
  flags: Uint8Array; // 1 = directory, 0 = file
  sizes: Uint32Array;
  archiveCounts: Uint16Array; // family archive count, 0 for non-family entries
};

const DB_NAME = "revonline-pg-index";
const DB_VERSION = 2;
const STORE = "indexes";

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) {
        db.createObjectStore(STORE, { keyPath: "key" });
      } else {
        // Previous cache format (v1) stored full JS objects and is incompatible.
        try {
          req.transaction?.objectStore(STORE).clear();
        } catch {
          // ignore
        }
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error("IndexedDB open failed"));
  });
}

function reqToPromise<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error("IndexedDB request failed"));
  });
}

function entryName(path: string): string {
  if (path.startsWith("__f__:")) {
    const sep = path.indexOf("::");
    const inner = (sep === -1 ? "" : path.slice(sep + 2)).replace(/\\/g, "/");
    const parts = inner.split("/").filter(Boolean);
    return parts[parts.length - 1] ?? inner;
  }
  const normalized = path.replace(/\\/g, "/");
  const stripped = normalized.replace(/^__(?:vdir|fam)__:/, "");
  const parts = stripped.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? stripped;
}

function entryExtension(name: string): string {
  const idx = name.lastIndexOf(".");
  if (idx === -1 || idx === name.length - 1) return "";
  return name.slice(idx + 1).toLowerCase();
}

function decodeEntry(
  path: string,
  isDir: boolean,
  size: number,
  archiveCount: number,
): PgEntry {
  const name = entryName(path);
  const out: PgEntry = {
    name,
    path,
    is_dir: isDir,
    extension: isDir ? "" : entryExtension(name),
    size,
  };
  if (archiveCount > 0) out.archiveCount = archiveCount;
  return out;
}

function isCompactRecord(rec: unknown): rec is CompactCacheRecord {
  if (!rec || typeof rec !== "object") return false;
  const r = rec as Partial<CompactCacheRecord>;
  return (
    r.version === 2 &&
    typeof r.key === "string" &&
    Array.isArray(r.paths) &&
    r.flags instanceof Uint8Array &&
    r.sizes instanceof Uint32Array &&
    r.archiveCounts instanceof Uint16Array &&
    r.paths.length === r.flags.length &&
    r.paths.length === r.sizes.length &&
    r.paths.length === r.archiveCounts.length
  );
}

export async function loadIndexCache(key: string): Promise<PgEntry[] | null> {
  try {
    const db = await openDb();
    const tx = db.transaction(STORE, "readonly");
    const store = tx.objectStore(STORE);
    const rec = await reqToPromise(store.get(key));
    db.close();
    if (!isCompactRecord(rec)) return null;
    const n = rec.paths.length;
    const out = new Array<PgEntry>(n);
    for (let i = 0; i < n; i++) {
      out[i] = decodeEntry(rec.paths[i], rec.flags[i] === 1, rec.sizes[i], rec.archiveCounts[i]);
    }
    return out;
  } catch {
    return null;
  }
}

export async function saveIndexCache(key: string, entries: PgEntry[]): Promise<void> {
  const n = entries.length;
  const paths = new Array<string>(n);
  const flags = new Uint8Array(n);
  const sizes = new Uint32Array(n);
  const archiveCounts = new Uint16Array(n);
  for (let i = 0; i < n; i++) {
    const e = entries[i];
    paths[i] = e.path;
    flags[i] = e.is_dir ? 1 : 0;
    sizes[i] = e.size >>> 0;
    archiveCounts[i] = e.archiveCount && e.archiveCount > 0 && e.archiveCount < 65536 ? e.archiveCount : 0;
  }
  const rec: CompactCacheRecord = {
    key,
    createdAt: Date.now(),
    version: 2,
    count: n,
    paths,
    flags,
    sizes,
    archiveCounts,
  };

  const db = await openDb();
  const tx = db.transaction(STORE, "readwrite");
  const store = tx.objectStore(STORE);
  await reqToPromise(store.put(rec));
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error("IndexedDB tx failed"));
    tx.onabort = () => reject(tx.error || new Error("IndexedDB tx aborted"));
  });
  db.close();
}

export async function clearIndexCache(): Promise<void> {
  const db = await openDb();
  const tx = db.transaction(STORE, "readwrite");
  const store = tx.objectStore(STORE);
  await reqToPromise(store.clear());
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error("IndexedDB tx failed"));
    tx.onabort = () => reject(tx.error || new Error("IndexedDB tx aborted"));
  });
  db.close();
}

// --- Last index session metadata (small, localStorage) ---

const LAST_SESSION_STORAGE = "revonline:last-index-session";

export type LastIndexSession = { key: string; label: string };

export function saveLastIndexSession(session: LastIndexSession): void {
  try {
    localStorage.setItem(LAST_SESSION_STORAGE, JSON.stringify(session));
  } catch {
    // ignore
  }
}

export function loadLastIndexSession(): LastIndexSession | null {
  try {
    const raw = localStorage.getItem(LAST_SESSION_STORAGE);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<LastIndexSession>;
    if (typeof parsed.key !== "string" || typeof parsed.label !== "string") return null;
    return { key: parsed.key, label: parsed.label };
  } catch {
    return null;
  }
}

export function clearLastIndexSession(): void {
  try {
    localStorage.removeItem(LAST_SESSION_STORAGE);
  } catch {
    // ignore
  }
}

// --- Directory handle persistence (best-effort, Chromium) ---

const HANDLE_DB = "revonline-handles";
const HANDLE_STORE = "handles";
const HANDLE_KEY = "last-game-dir";

function openHandleDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(HANDLE_DB, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(HANDLE_STORE)) {
        db.createObjectStore(HANDLE_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error("IndexedDB open failed"));
  });
}

export async function saveLastDirectoryHandle(handle: any): Promise<void> {
  try {
    const db = await openHandleDb();
    const tx = db.transaction(HANDLE_STORE, "readwrite");
    tx.objectStore(HANDLE_STORE).put(handle, HANDLE_KEY);
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
    db.close();
  } catch {
    // ignore
  }
}

export async function loadLastDirectoryHandle(): Promise<any | null> {
  try {
    const db = await openHandleDb();
    const tx = db.transaction(HANDLE_STORE, "readonly");
    const handle = await reqToPromise(tx.objectStore(HANDLE_STORE).get(HANDLE_KEY));
    db.close();
    return handle ?? null;
  } catch {
    return null;
  }
}
