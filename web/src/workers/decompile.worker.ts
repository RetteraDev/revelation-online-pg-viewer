import init, { decompile_script } from "@/wasm/pkg/revonline_core.js";

type Req = { id: number; bytes: Uint8Array };
type Res =
  | { id: number; ok: true; source: string; clean: boolean }
  | { id: number; ok: false; error: string };

let ready: Promise<void> | null = null;

async function ensure() {
  if (!ready) ready = init().then(() => undefined);
  return ready;
}

self.onmessage = async (ev: MessageEvent<Req>) => {
  const { id, bytes } = ev.data;
  try {
    await ensure();
    const result = decompile_script(bytes) as { source: string; clean: boolean };
    const msg: Res = { id, ok: true, source: result.source, clean: result.clean };
    self.postMessage(msg);
  } catch (e) {
    const msg: Res = { id, ok: false, error: e instanceof Error ? e.message : String(e) };
    self.postMessage(msg);
  }
};
