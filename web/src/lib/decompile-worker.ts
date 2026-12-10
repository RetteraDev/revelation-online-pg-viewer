import type { DecompileResult } from "@/lib/pg";

type Res =
  | { id: number; ok: true; source: string; clean: boolean }
  | { id: number; ok: false; error: string };

let worker: Worker | null = null;
let seq = 0;
const pending = new Map<number, { resolve: (v: DecompileResult) => void; reject: (e: Error) => void }>();

function ensureWorker() {
  if (worker) return worker;
  worker = new Worker(new URL("../workers/decompile.worker.ts", import.meta.url), { type: "module" });
  worker.onmessage = (ev: MessageEvent<Res>) => {
    const msg = ev.data;
    const p = pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    if (msg.ok) p.resolve({ source: msg.source, clean: msg.clean });
    else p.reject(new Error(msg.error));
  };
  worker.onerror = (ev) => {
    const err = new Error(ev.message || "Ошибка worker декомпиляции");
    for (const [, p] of pending) p.reject(err);
    pending.clear();
  };
  return worker;
}

export function decompileInWorker(bytes: Uint8Array): Promise<DecompileResult> {
  const w = ensureWorker();
  const id = ++seq;
  return new Promise<DecompileResult>((resolve, reject) => {
    pending.set(id, { resolve, reject });
    // Передаём копию, чтобы transferable не ломал оригинал (он нужен для скачивания байткода).
    const copy = bytes.slice();
    w.postMessage({ id, bytes: copy }, [copy.buffer]);
  });
}

export function cancelDecompile(reason = "Декомпиляция отменена") {
  if (worker) {
    worker.terminate();
    worker = null;
  }
  for (const [, p] of pending) p.reject(new Error(reason));
  pending.clear();
}
