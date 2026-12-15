import { useEffect, useMemo, useRef, useState } from "react"
import {
  ChevronDown,
  ChevronRight,
  FileCode2,
  Folder,
  FolderOpen,
  Loader2,
  Download,
  Ellipsis,
  RefreshCw,
  Search,
} from "lucide-react"
import { listDir, openGameFolder, readFileResolved, type PgEntry } from "@/lib/pg"
import { buildChildrenMap } from "@/lib/pgTree"
import {
  loadIndexCache,
  saveIndexCache,
  saveLastDirectoryHandle,
  loadLastDirectoryHandle,
  loadLastIndexSession,
  saveLastIndexSession,
} from "@/lib/indexCache"
import { Button } from "@/components/ui/button"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Input } from "@/components/ui/input"
import { Badge } from "@/components/ui/badge"
import { cn } from "@/lib/utils"

type Node = {
  name: string
  path: string
  isDir: boolean
  size: number
  expanded: boolean
  loaded: boolean
  loading: boolean
  error?: string
  children: Node[]
}

type PreviewState =
  | { status: "idle" }
  | { status: "loading"; path: string; name: string }
  | { status: "script"; path: string; name: string; source: string; clean: boolean; bytes: Uint8Array; sourceArchive?: string }
  | { status: "image"; path: string; name: string; url: string; bytes: Uint8Array; sourceArchive?: string }
  | { status: "audio"; path: string; name: string; url: string; bytes: Uint8Array; sourceArchive?: string; note?: string }
  | { status: "video"; path: string; name: string; url: string; bytes: Uint8Array; sourceArchive?: string; note?: string }
  | { status: "text"; path: string; name: string; text: string; bytes: Uint8Array; sourceArchive?: string }
  | { status: "model"; path: string; name: string; text: string; bytes: Uint8Array; sourceArchive?: string; note?: string }
  | { status: "unsupported"; path: string; name: string; message: string; bytes?: Uint8Array; sourceArchive?: string }
  | { status: "error"; path: string; name: string; message: string; bytes?: Uint8Array }

const PAGE_SIZE = 200

function innerPathOf(path: string): string {
  if (path.startsWith("__f__:")) {
    const sep = path.indexOf("::")
    return sep === -1 ? "" : path.slice(sep + 2)
  }
  if (path.startsWith("__fam__:") || path.startsWith("__vdir__:")) return path.replace(/^__\w+__:/, "")
  return path
}

function displayPath(path: string): string {
  if (path.startsWith("__vdir__:")) return path.slice("__vdir__:".length)
  if (path.startsWith("__fam__:")) return `архив: ${path.slice("__fam__:".length)}`
  return innerPathOf(path)
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function isScriptName(name: string) {
  const lower = name.toLowerCase()
  return lower.endsWith(".o") || lower.endsWith(".pyo") || lower.endsWith(".pyc")
}
function isImageName(name: string) {
  const lower = name.toLowerCase()
  return [".png", ".jpg", ".jpeg", ".gif", ".bmp", ".webp", ".dds"].some((ext) => lower.endsWith(ext))
}
function isAudioName(name: string) {
  const lower = name.toLowerCase()
  return [".ogg", ".mp3", ".mp2", ".wav"].some((ext) => lower.endsWith(ext))
}
function isVideoName(name: string) {
  const lower = name.toLowerCase()
  return [".mp4", ".webm", ".mov"].some((ext) => lower.endsWith(ext))
}
function isTextName(name: string) {
  const lower = name.toLowerCase()
  return [".txt", ".xml", ".ini", ".cfg", ".lua", ".json", ".csv", ".fx", ".hlsl", ".glsl", ".vsh", ".psh", ".sfx", ".mtl", ".log", ".dat", ".lst", ".def", ".properties", ".py"].some((ext) => lower.endsWith(ext))
}
function isModelName(name: string) {
  const lower = name.toLowerCase()
  return [".srt", ".geom", ".mesh", ".skeleton", ".model"].some((ext) => lower.endsWith(ext))
}
function imageMime(name: string): string {
  const lower = name.toLowerCase()
  if (lower.endsWith(".png")) return "image/png"
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg"
  if (lower.endsWith(".gif")) return "image/gif"
  if (lower.endsWith(".bmp")) return "image/bmp"
  if (lower.endsWith(".webp")) return "image/webp"
  if (lower.endsWith(".dds")) return "application/octet-stream"
  return "application/octet-stream"
}
function mediaMime(name: string): string {
  const lower = name.toLowerCase()
  if (lower.endsWith(".ogg")) return "audio/ogg"
  if (lower.endsWith(".mp3") || lower.endsWith(".mp2")) return "audio/mpeg"
  if (lower.endsWith(".wav")) return "audio/wav"
  if (lower.endsWith(".mp4")) return "video/mp4"
  if (lower.endsWith(".webm")) return "video/webm"
  if (lower.endsWith(".mov")) return "video/quicktime"
  return "application/octet-stream"
}

function sortNodes(nodes: Node[]): Node[] {
  return [...nodes].sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1
    return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" })
  })
}

function toNode(e: PgEntry): Node {
  return { name: e.name, path: e.path, isDir: e.is_dir, size: e.size, expanded: false, loaded: false, loading: false, children: [] }
}

function fingerprintFiles(files: FileList | File[]): string {
  const arr = Array.from(files as unknown as File[])
  const parts = arr
    .map((f) => {
      // Normalize relative path so selecting game root or its res/ folder
      // produces the same cache key for the same archives.
      const rp = ((f as any).webkitRelativePath || f.name).replace(/\\/g, "/")
      const segments: string[] = (rp as string).split("/").filter(Boolean)
      const resIdx = segments.findIndex((p: string) => p.toLowerCase() === "res")
      const rel = resIdx !== -1
        ? segments.slice(resIdx + 1).join("/")
        : segments.length > 1 ? segments.slice(1).join("/") : segments.join("/")
      return `${rel}|${f.size}|${(f as any).lastModified ?? 0}`
    })
    .sort()
  let h = 5381
  for (const p of parts) for (let i = 0; i < p.length; i++) h = ((h << 5) + h) ^ p.charCodeAt(i)
  return `v2:${arr.length}:${(h >>> 0).toString(16)}`
}

export default function App() {
  const folderInputRef = useRef<HTMLInputElement | null>(null)
  const [archiveName, setArchiveName] = useState<string | null>(null)
  const [tree, setTree] = useState<Node[]>([])
  const [query, setQuery] = useState("")
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  const [selectedPath, setSelectedPath] = useState<string | null>(null)
  const [visibleCounts, setVisibleCounts] = useState<Record<string, number>>({})
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [preview, setPreview] = useState<PreviewState>({ status: "idle" })
  const previewRef = useRef<PreviewState>({ status: "idle" })
  const previewReq = useRef(0)
  const objectUrlRef = useRef<string | null>(null)
  const indexRef = useRef<PgEntry[] | null>(null)
  const indexCancelRef = useRef(0)
  const childrenMapRef = useRef<Map<string, PgEntry[]> | null>(null)
  const [indexStatus, setIndexStatus] = useState<"idle" | "building" | "ready">("idle")
  const [indexCount, setIndexCount] = useState(0)
  const [indexDirsDone, setIndexDirsDone] = useState(0)
  const [indexDirsTotal, setIndexDirsTotal] = useState(0)
  const [indexSource, setIndexSource] = useState<"cache" | "built" | null>(null)
  const [cacheSaveState, setCacheSaveState] = useState<"idle" | "saving" | "saved" | "error">("idle")
  const [cacheSaveError, setCacheSaveError] = useState<string | null>(null)
  const [restoringCache, setRestoringCache] = useState(true)
  const [vfsConnected, setVfsConnected] = useState(false)
  const [lastPickedFiles, setLastPickedFiles] = useState<File[] | null>(null)
  const [savedHandleAvailable, setSavedHandleAvailable] = useState(false)
  const vfsConnectedRef = useRef(false)
  const folderFingerprintRef = useRef<string | null>(null)
  const initRef = useRef(false)

  function setConnected(value: boolean) {
    vfsConnectedRef.current = value
    setVfsConnected(value)
  }

  function clearObjectUrl() {
    if (objectUrlRef.current && objectUrlRef.current.startsWith("blob:")) URL.revokeObjectURL(objectUrlRef.current)
    objectUrlRef.current = null
  }
  function setPreviewState(next: PreviewState) {
    const prev = previewRef.current
    const prevUrl = (prev as any).url
    const nextUrl = (next as any).url
    if (prevUrl && prevUrl !== nextUrl) clearObjectUrl()
    if (nextUrl && typeof nextUrl === "string" && nextUrl.startsWith("blob:")) objectUrlRef.current = nextUrl
    previewRef.current = next
    setPreview(next)
  }

  function applyIndex(entries: PgEntry[], source: "cache" | "built") {
    indexRef.current = entries
    const map = buildChildrenMap(entries)
    childrenMapRef.current = map
    const rootEntries = map.get("") || []
    setTree(sortNodes(rootEntries.map(toNode)))
    setIndexCount(entries.length)
    const dirs = entries.filter((n) => n.is_dir).length + 1
    setIndexDirsDone(dirs)
    setIndexDirsTotal(dirs)
    setIndexSource(source)
    setIndexStatus("ready")
  }

  // Restore the last cached index immediately after page reload, without
  // walking Archive directory listings. If the saved directory handle still
  // has permission, reconnect the VFS silently as well.
  useEffect(() => {
    if (initRef.current) return
    initRef.current = true
    void (async () => {
      try {
        const handle = await loadLastDirectoryHandle()
        if (handle) setSavedHandleAvailable(true)
        const last = loadLastIndexSession()
        if (!last) return
        const cached = await loadIndexCache(last.key)
        if (!cached || cached.length === 0) return
        folderFingerprintRef.current = last.key
        setArchiveName(last.label || "res (VFS)")
        applyIndex(cached, "cache")
        setCacheSaveState("saved")
        if (handle) {
          let perm: string | null = null
          try {
            perm = (await (handle as any).queryPermission?.({ mode: "read" })) ?? null
          } catch {
            perm = null
          }
          if (perm === "granted") {
            const files = await collectPgFilesFromGameOrRes(handle)
            if (files.length > 0) await onOpenFolder(files)
          }
        }
      } finally {
        setRestoringCache(false)
      }
    })()
  }, [])

  async function buildIndex(token: number, fingerprint: string, label: string) {
    setIndexStatus("building")
    setIndexSource(null)
    setIndexCount(0)
    setIndexDirsDone(0)
    setIndexDirsTotal(1)
    const out: PgEntry[] = []
    const pending: string[] = [""]
    let active = 0
    let dirsDone = 0
    let dirsDiscovered = 1

    await new Promise<void>((resolve) => {
      const pump = () => {
        if (indexCancelRef.current !== token) { resolve(); return }
        while (active < 6 && pending.length > 0) {
          const dir = pending.shift()!
          active++
          void listDir(dir)
            .then((entries) => {
              if (indexCancelRef.current !== token) return
              for (const e of entries) {
                out.push(e)
                if (e.is_dir) { pending.push(e.path); dirsDiscovered++ }
              }
            })
            .catch(() => { /* skip problematic dirs */ })
            .finally(() => {
              active--
              dirsDone++
              if (indexCancelRef.current !== token) { resolve(); return }
              if (dirsDone % 5 === 0 || (active === 0 && pending.length === 0)) {
                setIndexCount(out.length); setIndexDirsDone(dirsDone); setIndexDirsTotal(dirsDiscovered)
              }
              if (active === 0 && pending.length === 0) resolve(); else pump()
            })
        }
        if (active === 0 && pending.length === 0) resolve()
      }
      pump()
    })

    if (indexCancelRef.current !== token) return
    applyIndex(out, "built")
    saveLastIndexSession({ key: fingerprint, label })
    setCacheSaveState("saving")
    setCacheSaveError(null)
    void saveIndexCache(fingerprint, out)
      .then(() => {
        if (folderFingerprintRef.current === fingerprint) setCacheSaveState("saved")
      })
      .catch((e) => {
        if (folderFingerprintRef.current === fingerprint) {
          setCacheSaveState("error")
          setCacheSaveError(e instanceof Error ? e.message : String(e))
        }
      })
  }

  async function onOpenFolder(files: FileList | File[], opts?: { forceReindex?: boolean }) {
    const list = Array.from(files)
    if (list.length === 0) return
    const fp = fingerprintFiles(list)

    // Same folder whose index is already in memory (e.g. reconnect after reload,
    // or opening the same folder again): only reconnect the VFS, keep the tree/view.
    if (!opts?.forceReindex && folderFingerprintRef.current === fp && indexRef.current) {
      setBusy(true)
      setError(null)
      try {
        const info = await openGameFolder(list)
        const label = info.archives ? `${info.name} (${info.archives} архивов)` : info.name
        setArchiveName(label)
        setLastPickedFiles(list)
        setConnected(true)
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e))
      } finally {
        setBusy(false)
      }
      return
    }

    const openToken = ++indexCancelRef.current
    indexRef.current = null
    childrenMapRef.current = null
    folderFingerprintRef.current = null
    setIndexStatus("idle")
    setIndexSource(null)
    setIndexCount(0)
    setIndexDirsDone(0)
    setIndexDirsTotal(0)
    setCacheSaveState("idle")
    setCacheSaveError(null)
    setBusy(true)
    setError(null)
    setSelectedPath(null)
    setPreviewState({ status: "idle" })
    setExpanded(new Set())
    setVisibleCounts({})
    setTree([])
    setConnected(false)
    try {
      const info = await openGameFolder(list)
      if (indexCancelRef.current !== openToken) return
      const label = info.archives ? `${info.name} (${info.archives} архивов)` : info.name
      setArchiveName(label)
      folderFingerprintRef.current = fp
      setLastPickedFiles(list)
      setConnected(true)

      if (!opts?.forceReindex) {
        const cached = await loadIndexCache(fp)
        if (indexCancelRef.current !== openToken) return
        if (cached && cached.length > 0) {
          applyIndex(cached, "cache")
          saveLastIndexSession({ key: fp, label })
          setCacheSaveState("saved")
          return
        }
      }
      const token = ++indexCancelRef.current
      await buildIndex(token, fp, label)
    } catch (e) {
      if (indexCancelRef.current !== openToken) return
      setError(e instanceof Error ? e.message : String(e))
      setTree([])
      setArchiveName(null)
      folderFingerprintRef.current = null
      setLastPickedFiles(null)
      setConnected(false)
    } finally {
      setBusy(false)
    }
  }

  async function onReindex() {
    let files = lastPickedFiles
    if (!files || files.length === 0) {
      const handle = await loadLastDirectoryHandle()
      if (!handle) {
        setError("Нет сохранённой папки для переиндексации. Откройте папку игры заново.")
        return
      }
      setError(null)
      try {
        const perm = await (handle as any).requestPermission?.({ mode: "read" })
        if (perm && perm !== "granted") {
          setError("Нет доступа к папке. Откройте папку игры заново.")
          return
        }
        files = await collectPgFilesFromGameOrRes(handle)
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e))
        return
      }
    }
    if (!files || files.length === 0) {
      setError("В сохранённой папке не найдено .pg архивов.")
      return
    }
    await onOpenFolder(files, { forceReindex: true })
  }

  async function collectPgFilesFromGameOrRes(dirHandle: any): Promise<File[]> {
    const rootName = (dirHandle?.name || "").toLowerCase()
    const isRes = rootName === "res"
    const out: File[] = []
    const walk = async (handle: any, prefix: string, atRoot: boolean) => {
      const iter = handle.entries ? handle.entries() : (async function* () { for await (const v of handle.values()) yield [v.name, v] })()
      for await (const [name, h] of iter as any) {
        const path = prefix ? `${prefix}/${name}` : name
        if (h.kind === "file") {
          if (/\.pg$/i.test(String(name))) {
            const file = await h.getFile()
            try { Object.defineProperty(file, "webkitRelativePath", { value: path, configurable: true }) } catch {}
            out.push(file)
          }
        } else if (h.kind === "directory") {
          const lower = String(name).toLowerCase()
          if (atRoot && !isRes && lower !== "res") continue
          await walk(h, path, false)
        }
      }
    }
    await walk(dirHandle, (dirHandle?.name || "root"), true)
    return out
  }

  async function onPickFolder() {
    setError(null)
    try {
      const picker = (window as any).showDirectoryPicker
      if (picker) {
        const dirHandle = await (window as any).showDirectoryPicker({ mode: "read" })
        setBusy(true)
        const files = await collectPgFilesFromGameOrRes(dirHandle)
        if (files.length === 0) {
          setError("В выбранной папке не найдено .pg архивов. Выберите корень игры или папку res.")
          setBusy(false)
          return
        }
        void saveLastDirectoryHandle(dirHandle)
        await onOpenFolder(files)
        return
      }
    } catch (e: any) {
      if (e && e.name === "AbortError") { setBusy(false); return }
      console.warn("[pg] folder picker failed, fallback to input", e)
    }
    folderInputRef.current?.click()
  }

  async function onOpenLastFolder() {
    setError(null)
    try {
      const handle = await loadLastDirectoryHandle()
      if (!handle) { setSavedHandleAvailable(false); return }
      const perm = await (handle as any).requestPermission?.({ mode: "read" })
      if (perm && perm !== "granted") { setError("Нет доступа к папке. Выберите папку заново."); return }
      setBusy(true)
      const files = await collectPgFilesFromGameOrRes(handle)
      if (files.length === 0) { setError("В выбранной папке не найдено .pg архивов."); setBusy(false); return }
      await onOpenFolder(files)
    } catch (e: any) {
      if (e && e.name === "AbortError") { setBusy(false); return }
      setError(e instanceof Error ? e.message : String(e))
      setBusy(false)
    }
  }

  async function ensureVfsConnected(): Promise<boolean> {
    if (vfsConnectedRef.current) return true
    try {
      const handle = await loadLastDirectoryHandle()
      if (!handle) return false
      const perm = await (handle as any).requestPermission?.({ mode: "read" })
      if (perm && perm !== "granted") return false
      const files = await collectPgFilesFromGameOrRes(handle)
      if (files.length === 0) return false
      await onOpenFolder(files)
      return vfsConnectedRef.current
    } catch (e) {
      console.warn("[pg] connect failed", e)
      return false
    }
  }

  async function toggle(node: Node) {
    const isOpen = expanded.has(node.path)
    if (isOpen) {
      setExpanded((prev) => { const next = new Set(prev); next.delete(node.path); return next })
      return
    }
    setExpanded((prev) => new Set(prev).add(node.path))
    if (node.loaded || node.loading) return

    const map = childrenMapRef.current
    if (map) {
      const children = sortNodes((map.get(node.path) || []).map(toNode))
      setTree((prev) => updateNode(prev, node.path, (n) => ({ ...n, children, loaded: true, loading: false })))
      return
    }
    setTree((prev) => updateNode(prev, node.path, (n) => ({ ...n, loading: true, error: undefined })))
    try {
      const children = sortNodes((await listDir(node.path)).map(toNode))
      setTree((prev) => updateNode(prev, node.path, (n) => ({ ...n, children, loaded: true, loading: false })))
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      setTree((prev) => updateNode(prev, node.path, (n) => ({ ...n, loading: false, error: msg })))
    }
  }

  function updateNode(nodes: Node[], path: string, updater: (n: Node) => Node): Node[] {
    return nodes.map((n) => {
      if (n.path === path) return updater(n)
      if (n.children.length > 0) return { ...n, children: updateNode(n.children, path, updater) }
      return n
    })
  }

  async function onSelectFile(path: string, name: string) {
    setSelectedPath(path)
    const req = ++previewReq.current
    setPreviewState({ status: "loading", path, name })
    try {
      if (!vfsConnectedRef.current) {
        const ok = await ensureVfsConnected()
        if (previewReq.current !== req) return
        if (!ok) {
          setPreviewState({
            status: "error",
            path,
            name,
            message: "Папка с архивами не подключена после обновления страницы. Нажмите «Подключить прошлую папку» или откройте папку игры заново — индекс и дерево при этом не перечитываются.",
          })
          return
        }
      }
      const res = await readFileResolved(path)
      if (previewReq.current !== req) return
      const bytes = res.bytes
      const sourceArchive = res.sourceArchive

      if (isImageName(name)) {
        const lower = name.toLowerCase()
        const url = lower.endsWith(".dds")
          ? ddsToDataUrl(bytes)
          : URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: imageMime(name) }))
        setPreviewState({ status: "image", path, name, url, bytes, sourceArchive })
        return
      }
      if (isAudioName(name) || isVideoName(name)) {
        const url = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: mediaMime(name) }))
        if (isAudioName(name)) setPreviewState({ status: "audio", path, name, url, bytes, sourceArchive })
        else setPreviewState({ status: "video", path, name, url, bytes, sourceArchive })
        return
      }
      if (isTextName(name)) {
        const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes)
        setPreviewState({ status: "text", path, name, text, bytes, sourceArchive })
        return
      }
      if (isModelName(name)) {
        const text = `Model: ${name}\nBytes: ${bytes.length}\nSource archive: ${sourceArchive}\nPath: ${innerPathOf(path)}\n\n(3D preview будет добавлен позже; файл читается корректно и готов для импорта.)`
        setPreviewState({ status: "model", path, name, text, bytes, sourceArchive })
        return
      }
      if (isScriptName(name)) {
        // decompile via worker-less direct call? Keep simple: show as unsupported for now in this recovered build.
        // TODO: restore decompile worker integration.
        setPreviewState({ status: "unsupported", path, name, message: "Скрипт найден. Декомпиляция будет подключена в этом билде следующим шагом.", bytes, sourceArchive })
        return
      }
      setPreviewState({ status: "unsupported", path, name, message: "Этот тип файла пока не поддерживается для предпросмотра. Можно скачать файл.", bytes, sourceArchive })
    } catch (e) {
      if (previewReq.current !== req) return
      setPreviewState({ status: "error", path, name, message: e instanceof Error ? e.message : String(e) })
    }
  }

  function renderNode(node: Node, depth: number) {
    const isOpen = expanded.has(node.path)
    const visibleChildren = node.children.slice(0, visibleCounts[node.path] ?? PAGE_SIZE)
    return (
      <div key={node.path}>
        <div
          className={cn(
            "group flex min-h-8 w-full min-w-0 items-center gap-1 rounded-sm px-2 py-1 text-[13px] hover:bg-accent",
            selectedPath === node.path && "bg-accent text-accent-foreground"
          )}
          style={{ paddingLeft: 8 + depth * 14 }}
          onClick={() => { if (node.isDir) void toggle(node); else void onSelectFile(node.path, node.name) }}
          role="button"
          tabIndex={0}
          onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); if (node.isDir) void toggle(node); else void onSelectFile(node.path, node.name) } }}
          title={displayPath(node.path)}
        >
          <span className="inline-flex size-4 shrink-0 items-center justify-center text-muted-foreground">
            {node.isDir ? (isOpen ? <ChevronDown className="size-4" /> : <ChevronRight className="size-4" />) : <span className="size-4" />}
          </span>
          <span className="inline-flex size-4 shrink-0 items-center justify-center text-muted-foreground">
            {node.isDir ? (isOpen ? <FolderOpen className="size-4" /> : <Folder className="size-4" />) : <FileCode2 className="size-4" />}
          </span>
          <span className="min-w-0 flex-1 truncate">{node.name}</span>
          {!node.isDir && <span className="ml-2 shrink-0 text-[11px] tabular-nums text-muted-foreground">{formatSize(node.size)}</span>}
          {node.isDir && node.loading && <Loader2 className="ml-2 size-3.5 shrink-0 animate-spin text-muted-foreground" />}
        </div>
        {node.error && isOpen && (
          <div className="px-2 py-1 text-xs text-red-400" style={{ paddingLeft: 28 + depth * 14 }}>{node.error}</div>
        )}
        {node.isDir && isOpen && (
          <div>
            {visibleChildren.map((c) => renderNode(c, depth + 1))}
            {node.children.length > visibleChildren.length && (
              <button type="button" className="flex h-8 w-full items-center justify-center rounded-sm px-2 text-muted-foreground hover:bg-accent hover:text-foreground"
                style={{ paddingLeft: 8 + (depth + 1) * 14 }}
                onClick={() => setVisibleCounts((p) => ({ ...p, [node.path]: (p[node.path] ?? PAGE_SIZE) + PAGE_SIZE }))}
                title="Показать ещё">
                <Ellipsis className="size-4" />
              </button>
            )}
          </div>
        )}
      </div>
    )
  }

  const qTrimmed = query.trim()
  const lowerQ = qTrimmed.toLowerCase()
  const searchResults = useMemo(() => {
    if (!qTrimmed) return null
    const source = indexRef.current
    if (!source) return null
    const matched = source.filter((n) => n.name.toLowerCase().includes(lowerQ) || n.path.toLowerCase().includes(lowerQ))
    matched.sort((a, b) => { if (a.is_dir !== b.is_dir) return a.is_dir ? -1 : 1; return a.path.localeCompare(b.path) })
    return matched.slice(0, 2000).map(toNode)
  }, [qTrimmed, lowerQ, indexStatus, indexCount])

  const rootCount = visibleCounts["__root__"] ?? PAGE_SIZE
  const visibleRoot = tree.slice(0, rootCount)

  return (
    <div className="h-screen overflow-hidden bg-background text-foreground">
      <div className="flex h-full flex-col">
        <header className="flex h-14 shrink-0 items-center justify-between border-b px-4">
          <div className="flex items-center gap-3">
            <div className="font-semibold">RevOnline PG Viewer</div>
            {archiveName && <Badge variant="secondary" className="font-normal">{archiveName}</Badge>}
          </div>
          <div className="flex items-center gap-2">
            <input
              ref={(el) => { folderInputRef.current = el; if (el) { el.setAttribute("webkitdirectory", ""); el.setAttribute("directory", "") } }}
              type="file"
              className="hidden"
              multiple
              onChange={(e) => {
                const files = e.target.files
                e.target.value = ""
                if (!files || files.length === 0) { setError("Папка не выбрана или браузер не вернул файлы."); return }
                void onOpenFolder(files)
              }}
            />
            <Button size="sm" disabled={busy} onClick={() => void onPickFolder()}>
              {busy ? <Loader2 className="mr-2 size-4 animate-spin" /> : null}
              Открыть папку игры
            </Button>
            {archiveName && (
              <Button variant="outline" size="sm" disabled={busy || indexStatus === "building"} onClick={() => void onReindex()}>
                <RefreshCw className="mr-2 size-4" />
                Переиндексировать
              </Button>
            )}
            {!archiveName && savedHandleAvailable && (
              <Button variant="outline" size="sm" disabled={busy} onClick={() => void onOpenLastFolder()}>
                Открыть прошлую папку
              </Button>
            )}
          </div>
        </header>

        <main className="flex min-h-0 flex-1 overflow-hidden">
          <aside className="flex w-[24rem] shrink-0 flex-col border-r">
            <div className="flex h-10 shrink-0 items-center border-b px-2">
              <div className="relative w-full">
                <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
                <Input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Поиск (имя или путь)..." className="h-8 pl-8 text-[13px]" disabled={!archiveName} />
              </div>
            </div>

            <ScrollArea className="min-h-0 flex-1">
              <div className="w-full overflow-x-hidden p-1">
                {error && <div className="px-2 py-2 text-sm text-red-400">{error}</div>}
                {restoringCache && !archiveName && !error && (
                  <div className="flex items-center justify-center gap-2 px-3 py-6 text-sm text-muted-foreground">
                    <Loader2 className="size-4 animate-spin" /> Загрузка сохранённого индекса...
                  </div>
                )}
                {!archiveName && !error && !restoringCache && (
                  <div className="px-3 py-6 text-center text-sm text-muted-foreground">Откройте папку игры (res), чтобы увидеть содержимое архивов.</div>
                )}

                {archiveName && (indexStatus === "building" || indexStatus === "ready") && (
                  <div className="px-2 py-2 text-xs text-muted-foreground space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="flex items-center gap-2">
                        {indexStatus === "building" && <Loader2 className="size-3.5 animate-spin" />}
                        <span>{indexStatus === "building" ? "Индексация..." : "Индекс готов"}</span>
                      </span>
                      <span className="tabular-nums">{indexDirsDone}/{indexDirsTotal || "?"} папок</span>
                    </div>
                    <div className="h-1.5 w-full overflow-hidden rounded bg-muted">
                      <div className="h-full bg-primary transition-all" style={{ width: `${indexDirsTotal > 0 ? Math.min(100, (indexDirsDone / indexDirsTotal) * 100) : 0}%` }} />
                    </div>
                    <div className="flex items-center justify-between gap-2 text-[11px]">
                      <span>Записей: {indexCount}</span>
                      <span>{indexStatus === "building" ? `Осталось папок: ${Math.max(0, indexDirsTotal - indexDirsDone)}` : `Всего папок: ${indexDirsTotal}`}</span>
                    </div>
                    {indexStatus === "ready" && (
                      <div className="text-[11px]">
                        {indexSource === "cache" ? "Загружено из кэша IndexedDB" : "Индекс построен"}
                        {cacheSaveState === "saving" && " · сохранение кэша..."}
                        {cacheSaveState === "saved" && " · кэш сохранён"}
                        {cacheSaveState === "error" && ` · кэш не сохранён: ${cacheSaveError ?? "ошибка"}`}
                      </div>
                    )}
                  </div>
                )}

                {!restoringCache && indexStatus === "ready" && !vfsConnected && !busy && (
                  <div className="mx-2 my-2 space-y-2 rounded-md border bg-muted/40 px-2 py-2 text-xs text-muted-foreground">
                    <div>Дерево загружено из кэша. Чтобы открывать файлы, подключите папку.</div>
                    <Button
                      size="sm"
                      className="h-7 w-full"
                      onClick={() => { if (savedHandleAvailable) void onOpenLastFolder(); else void onPickFolder() }}
                    >
                      {savedHandleAvailable ? "Подключить прошлую папку" : "Выбрать папку игры"}
                    </Button>
                  </div>
                )}

                {qTrimmed ? (
                  <>
                    {searchResults ? (
                      <>
                        <div className="px-2 py-1 text-[11px] text-muted-foreground">Найдено: {searchResults.length}{searchResults.length >= 2000 ? "+" : ""}</div>
                        {searchResults.map((node) => (
                          <div key={node.path}
                            className={cn("group flex min-h-8 w-full min-w-0 items-center gap-2 rounded-sm px-2 py-1 text-[13px] hover:bg-accent", selectedPath === node.path && "bg-accent text-accent-foreground")}
                            role="button" tabIndex={0}
                            onClick={() => { if (!node.isDir) void onSelectFile(node.path, node.name) }}
                            onKeyDown={(e) => { if ((e.key === "Enter" || e.key === " ") && !node.isDir) { e.preventDefault(); void onSelectFile(node.path, node.name) } }}
                            title={displayPath(node.path)}>
                            <span className="inline-flex size-4 shrink-0 items-center justify-center text-muted-foreground">
                              {node.isDir ? <Folder className="size-4" /> : <FileCode2 className="size-4" />}
                            </span>
                            <span className="min-w-0 flex-1">
                              <div className="truncate">{node.name}</div>
                              <div className="truncate text-[11px] text-muted-foreground">{displayPath(node.path)}</div>
                            </span>
                          </div>
                        ))}
                      </>
                    ) : (
                      <div className="px-3 py-6 text-center text-sm text-muted-foreground">{indexStatus === "building" ? "Идёт индексация..." : "Нет индекса"}</div>
                    )}
                  </>
                ) : (
                  <>
                    {archiveName && indexStatus === "ready" && tree.length === 0 && (
                      <div className="px-3 py-6 text-center text-sm text-muted-foreground">
                        Индекс пуст (записей: {indexCount}).
                      </div>
                    )}
                    {visibleRoot.map((n) => renderNode(n, 0))}
                    {tree.length > rootCount && (
                      <button type="button" className="flex h-8 w-full items-center justify-center rounded-sm px-2 text-muted-foreground hover:bg-accent hover:text-foreground"
                        onClick={() => setVisibleCounts((p) => ({ ...p, ["__root__"]: (p["__root__"] ?? PAGE_SIZE) + PAGE_SIZE }))} title="Показать ещё">
                        <Ellipsis className="size-4" />
                      </button>
                    )}
                  </>
                )}
              </div>
            </ScrollArea>
          </aside>

          <section className="flex min-w-0 flex-1 flex-col">
            <div className="flex h-10 shrink-0 items-center justify-between gap-3 border-b px-4 text-sm">
              <div className="min-w-0">
                <div className="truncate text-muted-foreground">{selectedPath ? innerPathOf(selectedPath) : "Файл не выбран"}</div>
                {preview.status !== "idle" && preview.status !== "loading" && "sourceArchive" in preview && preview.sourceArchive && (
                  <div className="truncate text-[11px] text-muted-foreground/80">Источник: {preview.sourceArchive}</div>
                )}
              </div>
              {preview.status !== "idle" && preview.status !== "loading" && (preview as any).bytes && (
                <Button variant="outline" size="sm" onClick={() => {
                  const p = preview as any
                  const mime = p.status === "image" ? imageMime(p.name) : p.status === "audio" || p.status === "video" ? mediaMime(p.name) : "application/octet-stream"
                  downloadBlob(p.name, p.bytes, mime)
                }}>
                  <Download className="size-4" /> Скачать
                </Button>
              )}
            </div>

            <div className="min-h-0 flex-1 overflow-hidden">
              {preview.status === "idle" && (
                <div className="flex h-full items-center justify-center p-6 text-sm text-muted-foreground">
                  {archiveName ? "Выберите файл в дереве." : "Откройте папку игры, чтобы увидеть объединённое содержимое архивов."}
                </div>
              )}
              {preview.status === "loading" && (
                <div className="flex h-full items-center justify-center gap-2 p-6 text-sm text-muted-foreground">
                  <Loader2 className="size-4 animate-spin" /> Чтение файла...
                </div>
              )}
              {preview.status === "unsupported" && (
                <div className="flex h-full items-center justify-center p-6 text-center text-sm text-muted-foreground">
                  <div><div className="mb-1 text-foreground/80">{preview.name}</div><div>{preview.message}</div></div>
                </div>
              )}
              {preview.status === "error" && (
                <div className="flex h-full items-center justify-center p-6 text-center text-sm">
                  <div className="max-w-2xl">
                    <div className="mb-2 text-foreground/80">{preview.name}</div>
                    <div className="rounded-md border border-red-900/40 bg-red-950/20 px-3 py-2 text-red-300">{preview.message}</div>
                  </div>
                </div>
              )}
              {preview.status === "text" && (
                <div className="flex h-full min-h-0 flex-col">
                  <div className="border-b px-4 py-2 text-xs text-muted-foreground">Текст: {preview.name}</div>
                  <ScrollArea className="min-h-0 flex-1"><pre className="p-4 text-[12px] leading-5 whitespace-pre-wrap break-words font-mono"><code>{preview.text}</code></pre></ScrollArea>
                </div>
              )}
              {preview.status === "model" && (
                <div className="flex h-full min-h-0 flex-col">
                  <div className="border-b px-4 py-2 text-xs text-muted-foreground">Модель: {preview.name}</div>
                  <ScrollArea className="min-h-0 flex-1"><pre className="p-4 text-[12px] leading-5 whitespace-pre-wrap break-words font-mono"><code>{preview.text}</code></pre></ScrollArea>
                </div>
              )}
              {preview.status === "image" && (
                <div className="flex h-full min-h-0 flex-col">
                  <div className="border-b px-4 py-2 text-xs text-muted-foreground">Изображение: {preview.name}</div>
                  <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto p-4">
                    <img src={preview.url} alt={preview.name} className="max-h-full max-w-full object-contain" />
                  </div>
                </div>
              )}
              {preview.status === "audio" && (
                <div className="flex h-full min-h-0 flex-col">
                  <div className="border-b px-4 py-2 text-xs text-muted-foreground">Аудио: {preview.name}</div>
                  <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-4 p-6">
                    <audio controls preload="metadata" src={preview.url} className="w-full max-w-2xl" />
                  </div>
                </div>
              )}
              {preview.status === "video" && (
                <div className="flex h-full min-h-0 flex-col">
                  <div className="border-b px-4 py-2 text-xs text-muted-foreground">Видео: {preview.name}</div>
                  <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-4 overflow-auto p-4">
                    <video controls preload="metadata" src={preview.url} className="max-h-full max-w-full rounded-md bg-black" />
                  </div>
                </div>
              )}
            </div>
          </section>
        </main>
      </div>
    </div>
  )
}

function ddsToDataUrl(bytes: Uint8Array): string {
  // Minimal DDS (DXT1/DXT5/uncompressed RGBA) decoder for preview.
  // Falls back to throwing if unsupported.
  if (bytes.length < 128) throw new Error("DDS too small")
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const magic = dv.getUint32(0, true)
  if (magic !== 0x20534444) throw new Error("Not a DDS")
  const height = dv.getUint32(12, true)
  const width = dv.getUint32(16, true)
  const pfFlags = dv.getUint32(80, true)
  const fourCC = String.fromCharCode(bytes[84], bytes[85], bytes[86], bytes[87])
  const hasFourCC = (pfFlags & 0x4) !== 0
  const isRGBA = (pfFlags & 0x41) === 0x41 // DDPF_RGB | DDPF_ALPHAPIXELS

  let rgba: Uint8ClampedArray
  let offset = 128
  // DX10 header
  if (hasFourCC && fourCC === "DX10") offset += 20

  if (hasFourCC && (fourCC === "DXT1" || fourCC === "DXT5" || fourCC === "DXT3")) {
    const blockSize = fourCC === "DXT1" ? 8 : 16
    rgba = new Uint8ClampedArray(width * height * 4)
    for (let y = 0; y < height; y += 4) {
      for (let x = 0; x < width; x += 4) {
        if (offset + blockSize > bytes.length) break
        const c0 = dv.getUint16(offset, true)
        const c1 = dv.getUint16(offset + 2, true)
        const colors: [number, number, number, number][] = []
        const rgb565 = (c: number): [number, number, number] => {
          const r = ((c >> 11) & 0x1f) * 255 / 31
          const g = ((c >> 5) & 0x3f) * 255 / 63
          const b = (c & 0x1f) * 255 / 31
          return [r, g, b]
        }
        const [r0,g0,b0] = rgb565(c0); const [r1,g1,b1] = rgb565(c1)
        colors.push([r0,g0,b0,255]); colors.push([r1,g1,b1,255])
        if (c0 > c1 || fourCC !== "DXT1") {
          colors.push([(2*r0+r1)/3,(2*g0+g1)/3,(2*b0+b1)/3,255])
          colors.push([(r0+2*r1)/3,(g0+2*g1)/3,(b0+2*b1)/3,255])
        } else {
          colors.push([(r0+r1)/2,(g0+g1)/2,(b0+b1)/2,255])
          colors.push([0,0,0,0])
        }
        let colorBits = dv.getUint32(offset + 4, true)
        let alphaBits = 0n
        if (fourCC === "DXT5") {
          const a0 = bytes[offset + 8]; const a1 = bytes[offset + 9]
          alphaBits = BigInt(dv.getUint32(offset + 10, true)) | (BigInt(dv.getUint16(offset + 14, true)) << 32n)
          const alphas: number[] = [a0,a1]
          if (a0 > a1) { for (let i=1;i<=6;i++) alphas.push(((7-i)*a0 + i*a1)/7) }
          else { for (let i=1;i<=4;i++) alphas.push(((5-i)*a0 + i*a1)/5); alphas.push(0); alphas.push(255) }
          for (let py=0; py<4; py++) for (let px=0; px<4; px++) {
            const idx = py*4+px
            const ai = Number((alphaBits >> BigInt(3*idx)) & 7n)
            const ci = (colorBits >> (2*idx)) & 3
            const yy=y+py, xx=x+px
            if (yy>=height||xx>=width) continue
            const di=(yy*width+xx)*4
            const c=colors[ci]; rgba[di]=c[0]; rgba[di+1]=c[1]; rgba[di+2]=c[2]; rgba[di+3]=alphas[ai]
          }
        } else {
          // DXT1/DXT3 (simplified: DXT3 alpha ignored except DXT1 punchthrough)
          for (let py=0; py<4; py++) for (let px=0; px<4; px++) {
            const idx = py*4+px
            const ci = (colorBits >> (2*idx)) & 3
            const yy=y+py, xx=x+px
            if (yy>=height||xx>=width) continue
            const di=(yy*width+xx)*4
            const c=colors[ci]; rgba[di]=c[0]; rgba[di+1]=c[1]; rgba[di+2]=c[2]; rgba[di+3]=c[3]
          }
        }
        offset += blockSize
      }
    }
  } else if (isRGBA) {
    rgba = new Uint8ClampedArray(width * height * 4)
    const rMask = dv.getUint32(84 + 4, true) || 0x00ff0000
    const gMask = dv.getUint32(88 + 4, true) || 0x0000ff00
    const bMask = dv.getUint32(92 + 4, true) || 0x000000ff
    const aMask = dv.getUint32(96 + 4, true) || 0xff000000
    const shift = (mask: number) => { if (!mask) return 0; let s=0; while(((mask>>s)&1)===0) s++; return s }
    const rs=shift(rMask), gs=shift(gMask), bs=shift(bMask), as=shift(aMask)
    const rsc=rMask?255/((rMask>>>rs)||1):1, gsc=gMask?255/((gMask>>>gs)||1):1, bsc=bMask?255/((bMask>>>bs)||1):1, asc=aMask?255/((aMask>>>as)||1):1
    for (let i=0;i<width*height;i++) {
      const p = dv.getUint32(offset + i*4, true)
      rgba[i*4] = ((p & rMask) >>> rs) * rsc
      rgba[i*4+1] = ((p & gMask) >>> gs) * gsc
      rgba[i*4+2] = ((p & bMask) >>> bs) * bsc
      rgba[i*4+3] = aMask ? ((p & aMask) >>> as) * asc : 255
    }
  } else {
    throw new Error(`Unsupported DDS format (${hasFourCC ? fourCC : "no-fourcc"})`)
  }

  const canvas = document.createElement("canvas")
  canvas.width = width; canvas.height = height
  const ctx = canvas.getContext("2d")
  if (!ctx) throw new Error("Canvas 2D unavailable")
  ctx.putImageData(new ImageData(rgba as Uint8ClampedArray<ArrayBuffer>, width, height), 0, 0)
  return canvas.toDataURL("image/png")
}

function downloadBlob(name: string, bytes: Uint8Array, mime: string) {
  const blob = new Blob([new Uint8Array(bytes)], { type: mime })
  const url = URL.createObjectURL(blob)
  const a = document.createElement("a")
  a.href = url
  a.download = name
  document.body.appendChild(a)
  a.click()
  a.remove()
  URL.revokeObjectURL(url)
}
